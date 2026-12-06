import { ScheduledPublicationService } from "../jobs/scheduled-publication";
import { expireAudienceCredentials } from "../audiences/identity";
import { directoryEventAuthoritiesFromEnvironment } from '../identity/directory-events';
import {
  SourceSyncService,
  sourceSyncConfigurationFromEnvironment,
} from "../source-sync/service";
import {
  InboundWebhooks,
  webhookConfigurationFromEnvironment,
  webhookExecutionBindings,
} from "../integrations/webhooks";
import { QuestionsService } from "../questions/service";
import { createServer } from "node:http";
import { Pool } from "pg";
import { migrate, assertSchemaCurrent } from "../database";
import { OidcAuth } from "./auth";
import { createIdentityRuntime } from "../identity/runtime";
import { RuntimeService } from "./knowledge";
import { createRuntimeHandler } from "./http";
import { bootstrapAccess, validateAccessBootstrap } from "../access/index";
import { authorizeInTransaction } from "../access/index";
import { StorageService, FileBlobStore, UrlCollector } from "../storage";
import {
  TrustedArtifactCollector,
  collectorConfigurationFromEnvironment,
} from "../storage/trusted-collector";
import { RefinementService } from "../refinement/service";
import {
  createSemanticProvider,
  semanticConfigFromEnvironment,
} from "../refinement/semantic";
import { HttpAdmission } from "./admission";
import { assertOperationalStartup } from "../operations";
import { createRuntimeJobs } from "../jobs/runtime";
import { directoryFromEnvironment } from "./directory";
import { z } from "zod";
import { ShutdownController, operationsProbeHandler } from "../operations";
import { modelConfig } from "./model";
import { modelAvailabilityProbe } from "./probe-model";
import {
  createExecutionVerifier,
  executionConfigFromEnvironment,
} from "../refinement/execution";
import { createOperationalHost } from "./operational-host";
import { OperationsLoop } from "./operations-loop";
import {
  monitorOnce,
  webhookAdapter,
  emailGatewayAdapter,
} from "../operations";
import { registerTrustedDestinations } from "../policy/model";
import {
  createCollaborationHost,
  collaborationDeliveryFromEnvironment,
} from "./collaboration-host";
import { scanHandoffs } from "../workflows/governance/maintenance";

if (!process.env.DATABASE_URL) throw Error("DATABASE_URL_REQUIRED");
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 12,
  connectionTimeoutMillis: 5000,
});
pool.on("error", () => console.error("IDLE_DATABASE_CONNECTION_LOST"));
if (process.argv.includes("--migrate")) {
  await migrate(pool);
  if (process.env.ACCESS_BOOTSTRAP_JSON) {
    const input = validateAccessBootstrap(
      JSON.parse(process.env.ACCESS_BOOTSTRAP_JSON),
    );
    for (const s of input.spaces ?? [])
      await pool.query(
        "INSERT INTO workspaces VALUES($1) ON CONFLICT DO NOTHING",
        [s.workspaceId],
      );
    await bootstrapAccess(pool, input);
  }
  await pool.end();
} else {
  await assertSchemaCurrent(pool);
  await assertOperationalStartup(pool);
  try {
    await registerTrustedDestinations(
      pool,
      JSON.parse(process.env.AKH_MODEL_DESTINATIONS_JSON ?? "[]"),
    );
  } catch {
    throw Error("POLICY_CONFIGURATION");
  }
  const approvers = z
    .array(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/))
    .max(100)
    .parse(JSON.parse(process.env.AKH_EMERGENCY_APPROVER_IDS ?? "[]"));
  const bindings = z
    .array(
      z
        .object({
          key: z.string().min(1).max(100),
          issuer: z.string().url(),
          externalGroupId: z.string().min(1).max(500),
          groupId: z.string().min(1).max(100),
          label: z.string().min(1).max(200),
        })
        .strict(),
    )
    .max(100)
    .parse(JSON.parse(process.env.AKH_IDENTITY_DIRECTORY_BINDINGS ?? "[]"));
  const identity = createIdentityRuntime(pool, {
    platformEmergencyApproverIds: approvers,
    directoryEventAuthorities: directoryEventAuthoritiesFromEnvironment(),
    ...(bindings.length ? { directoryBindings: bindings } : {}),
  });
  await identity.reconcileDirectoryEvents();
  const auth = await OidcAuth.create(pool, identity.authOptions);
  // Accepted in-flight jobs are visible after restart as interrupted, never silently successful.
  await pool.query(
    `UPDATE runtime_jobs SET status='failed',error_code='PROCESS_INTERRUPTED',finished_at=now() WHERE status='running';
     DELETE FROM batches WHERE data->>'requestAuthorizationPending'='true';
     DELETE FROM runtime_answers WHERE data->>'requestAuthorizationPending'='true';`,
  );
  const service = new RuntimeService(pool);
  if (!process.env.AKH_BLOB_ROOT) throw Error("STORAGE_NOT_CONFIGURED");
  const minimumAvailableBytes = Number(
    process.env.AKH_BLOB_MIN_AVAILABLE_BYTES ?? 64 * 1024 * 1024,
  );
  if (
    !Number.isSafeInteger(minimumAvailableBytes) ||
    minimumAvailableBytes < 5 * 1024 * 1024
  )
    throw Error("STORAGE_CAPACITY_CONFIGURATION");
  const storage = new StorageService(
    pool,
    new FileBlobStore(process.env.AKH_BLOB_ROOT),
    authorizeInTransaction,
    { minimumAvailableBytes },
  );
  const collector = new UrlCollector({
    enabled: process.env.AKH_URL_COLLECTION_ENABLED === "true",
    approvedOrigins: JSON.parse(
      process.env.AKH_APPROVED_COLLECTION_ORIGINS ?? "[]",
    ),
  });
  const artifacts = new TrustedArtifactCollector(
    storage,
    collectorConfigurationFromEnvironment(),
  );
  await artifacts.initialize();
  const refinement = new RefinementService(
    pool,
    authorizeInTransaction,
    createSemanticProvider(semanticConfigFromEnvironment()),
    {
      executionVerifier: createExecutionVerifier(
        executionConfigFromEnvironment(),
      ),
    },
  );
  const sourceSync = new SourceSyncService(
    pool,
    sourceSyncConfigurationFromEnvironment(),
  );
  await sourceSync.initialize();
  const operationalHost = await createOperationalHost({
    pool,
    authorize: authorizeInTransaction,
    contentRoot: process.env.AKH_BLOB_ROOT,
  });
  const operations = operationalHost.route;
  let platformOperatorIds: string[];
  try {
    platformOperatorIds = z
      .array(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/))
      .max(100)
      .parse(JSON.parse(process.env.AKH_PLATFORM_OPERATOR_IDS ?? "[]"));
  } catch {
    throw Error("PLATFORM_OPERATOR_CONFIGURATION_REQUIRED");
  }
  const directory = directoryFromEnvironment();
  const collaboration = createCollaborationHost(pool, auth.origin, {
    ...directory,
    ...collaborationDeliveryFromEnvironment(),
    dispatcherId: process.env.AKH_COLLABORATION_DISPATCHER_ID,
    inboxSigningKey: process.env.AKH_INBOX_SIGNING_KEY,
    inboxRetentionDays: z.coerce
      .number()
      .int()
      .min(1)
      .max(3650)
      .parse(process.env.AKH_INBOX_RETENTION_DAYS ?? 90),
  });

  // Only explicitly provisioned service/credential bindings may run scheduled
  // retention. These do not grant policy editing or ordinary administrative APIs.
  const retentionServices = z
    .array(
      z
        .object({
          workspaceId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
          principalId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
          credentialId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        })
        .strict(),
    )
    .max(100)
    .parse(JSON.parse(process.env.AKH_RETENTION_SERVICES_JSON ?? "[]"));
  const questions = new QuestionsService(pool, {
    runtime: service,
    authorize: authorizeInTransaction,
    runQuery: (ctx, question, mode, execution, context) =>
      service.query(ctx, question, mode, execution, context),
  });
  const webhookConfiguration = webhookConfigurationFromEnvironment();
  const jobs = createRuntimeJobs(pool, service, {
    inboundWebhookBindings: webhookExecutionBindings(webhookConfiguration),
    referenceOrigin: auth.origin,
    questions: questions.questionJobAdapter(),
    ...directory,
    platformOperatorIds,
    retentionServices,
    semanticLint: refinement.semanticJobAdapter(),
    revalidateInteractiveGrant: (binding) =>
      auth.revalidateInteractiveGrant(binding),
    assertInteractiveGrant: (db, binding) =>
      auth.assertInteractiveGrant(db, binding),
  });
  const shutdown = new ShutdownController();
  const telemetryPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1, connectionTimeoutMillis: 2000, statement_timeout: 3000,
  });
  telemetryPool.on("error", () => console.error("IDLE_TELEMETRY_CONNECTION_LOST"));
  const probeConfig = {
    telemetry: { value: null, capturedAt: 0 },
    telemetryPool,
    pool,
    shutdown,
    metricsToken: process.env.AKH_METRICS_TOKEN,
    modelProbe: modelAvailabilityProbe({
      ...modelConfig(),
      baseUrl: process.env.AGENT_KNOWLEDGE_HUB_LLM_BASE_URL,
      apiKey: process.env.AGENT_KNOWLEDGE_HUB_LLM_API_KEY,
    }),
    contentDirectory: process.env.AKH_BLOB_ROOT,
    minimumAvailableBytes,
  };
  const probe = operationsProbeHandler(probeConfig);
  const interval = Number(process.env.AKH_MONITOR_INTERVAL_MS ?? 60000);
  const alertConfig = process.env.AKH_ALERT_RELAY_URL
    ? {
        url: process.env.AKH_ALERT_RELAY_URL,
        allowedOrigins: z
          .array(z.string().url())
          .max(20)
          .parse(JSON.parse(process.env.AKH_ALERT_ALLOWED_ORIGINS ?? "[]")),
        token: process.env.AKH_ALERT_RELAY_TOKEN ?? "",
      }
    : undefined;
  const deliver = alertConfig
    ? process.env.AKH_ALERT_EMAIL_RECIPIENTS
      ? emailGatewayAdapter({
          ...alertConfig,
          recipients: z
            .array(z.string())
            .max(20)
            .parse(JSON.parse(process.env.AKH_ALERT_EMAIL_RECIPIENTS)),
        })
      : webhookAdapter(alertConfig)
    : async () => {
        throw Error("ALERT_DELIVERY_NOT_CONFIGURED");
      };
  const monitor = new OperationsLoop(
    () =>
      monitorOnce(operationalHost.service, probeConfig, {
        suppressionSeconds: 300,
        queueLimit: 100,
        deliver,
      }),
    {
      intervalMs: interval,
      onError: async () => {
        await operationalHost.service.queueAlert(
          "MONITOR_FAILED",
          `monitor-failed:${Math.floor(Date.now() / 300000)}`,
        );
      },
    },
  );
  const handoffs = new OperationsLoop(() => scanHandoffs(pool), {
    intervalMs: 60000,
    onError: async () => {
      await operationalHost.service.queueAlert(
        "HANDOFF_SCAN_FAILED",
        `handoff-scan-failed:${Math.floor(Date.now() / 300000)}`,
      );
    },
  });
  const guestCredentialSweep = new OperationsLoop(
    () => expireAudienceCredentials(pool), {
      intervalMs: 60000,
      onError: async () => {
        await operationalHost.service.queueAlert(
          "AUDIENCE_CREDENTIAL_SWEEP_FAILED",
          `audience-credential-sweep-failed:${Math.floor(Date.now() / 300000)}`,
        );
      },
    },
  );
  const scheduledPublications = new ScheduledPublicationService(
    pool,
    (row) => auth.backgroundContext(row),
    auth.sessionPolicy,
  );
  const publicationLoop = new OperationsLoop(
    () => scheduledPublications.runDue(),
    {
      intervalMs: 15000,
      onError: async () => {
        await operationalHost.service.queueAlert(
          "PUBLICATION_SCHEDULE_SCAN_FAILED",
          `publication-schedule-scan-failed:${Math.floor(Date.now() / 300000)}`,
        );
      },
    },
  );
  const webhooks = new InboundWebhooks(pool, jobs, webhookConfiguration);
  const inboundLoop = webhookConfiguration.length
    ? new OperationsLoop(() => webhooks.tick(), {
        intervalMs: 1000,
        onError: () => {
          /* Receipt remains pending; no false success or raw provider logging. */
        },
      })
    : undefined;
  const server = createServer(
    createRuntimeHandler({
      pool,
      service,
      auth,
      identityServices: identity.httpServices,
      origin: auth.origin,
      workspaceId: auth.workspaceId,
      storage,
      artifacts,
      collector,
      refinement,
      sourceSync,
      operations,
      jobs,
      webhooks,
      collaboration: collaboration.service,
      questions,
      platformOperatorIds,
      shutdown,
      probe,
      admission: new HttpAdmission(),
    }),
  );
  server.requestTimeout = 75000;
  server.headersTimeout = 10000;
  server.listen(Number(process.env.PORT || 8080), "0.0.0.0");
  jobs.start();
  inboundLoop?.start();
  if (process.env.AKH_COLLABORATION_DISPATCHER_ID) collaboration.worker.start();
  monitor.start();
  handoffs.start();
  guestCredentialSweep.start();
  publicationLoop.start();
  const stopImports =
    process.env.IMPORT_WORKER_ENABLED === "false"
      ? () => {}
      : service.imports.startWorker();
  const stop = () => {
    shutdown.draining = true;
    stopImports();
    server.close(async () => {
      await inboundLoop?.stop();
      await jobs.stop();
      await collaboration.worker.stop();
      await monitor.stop();
      await handoffs.stop();
      await guestCredentialSweep.stop();
      await publicationLoop.stop();
      await shutdown.drain(8000);
      await telemetryPool.end();
      await pool.end();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
