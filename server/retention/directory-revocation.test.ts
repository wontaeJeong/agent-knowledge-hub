import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { fixture, adoptFixture } from "../test-support";
import { AccessService, authorizeInTransaction } from "../access/index";
import { ContentRetentionService } from "./service";

test.each(["requester", "reviewer"])(
  "directory denial of the %s after approval stops pruning without deleting the artifact",
  async (subject) => {
    const f = await fixture();
    try {
      await adoptFixture(f.pool, f.workspaceId);
      const owner = {
          workspaceId: f.workspaceId,
          principalId: "fixture-owner",
        },
        reviewer = { ...f.ctx };
      const access = new AccessService(f.pool);
      await access.setGrant(owner, {
        principalId: "reviewer",
        role: "admin",
        expectedVersion: (await access.effective(owner)).space.policyVersion,
      });
      await f.pool.query(
        "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
        [f.workspaceId],
      );
      for (const [id, part] of [
        ["old-file", "old"],
        ["head-file", "head"],
      ])
        await f.pool.query(
          "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,$2,'page','topic',$3,5,'text/plain','fixture','clean','editor')",
          [
            f.workspaceId,
            id,
            createHash("sha256")
              .update(f.workspaceId + part)
              .digest("hex"),
          ],
        );
      await f.pool.query(
        "INSERT INTO storage_attachment_slots VALUES($1,'file-slot','page','topic','head-file',2,false)",
        [f.workspaceId],
      );
      await f.pool.query(
        "INSERT INTO storage_attachment_versions VALUES($1,'file-slot',1,'old-file'),($1,'file-slot',2,'head-file')",
        [f.workspaceId],
      );
      const service = new ContentRetentionService(
          f.pool,
          authorizeInTransaction,
        ),
        selection = [
          { kind: "attachment-version", slotId: "file-slot", revision: 1 },
        ];
      const preview = await service.previewPruning(owner, { selection });
      const plan = await service.planPruning(owner, {
        selection,
        previewHash: preview.hash,
        policyRevision: preview.policyRevision,
      });
      await service.reviewPruning(reviewer, {
        planId: plan.id,
        previewHash: preview.hash,
        decision: "approve",
      });
      const principal =
        subject === "requester" ? owner.principalId : reviewer.principalId;
      await f.pool.query(
        "INSERT INTO identity_event_connections(id,workspace_id,namespace_id,configuration_hash,approved_by,active) SELECT 'synthetic-denial',$1,namespace_id,'fixture','fixture-owner',true FROM access_spaces WHERE workspace_id=$1",
        [f.workspaceId],
      );
      await f.pool.query(
        "INSERT INTO identity_event_subjects(connection_id,principal_id,subject,last_sequence,active,owns_membership) VALUES('synthetic-denial',$1,$1,1,false,true)",
        [principal],
      );
      await expect(
        service.executePruning(owner, {
          planId: plan.id,
          previewHash: plan.previewHash,
        }),
      ).rejects.toThrow("UNAUTHENTICATED");
      expect(
        (
          await f.pool.query(
            "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
            [f.workspaceId],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (
          await f.pool.query(
            "SELECT 1 FROM operations_erased_artifacts WHERE workspace_id=$1 AND artifact_kind='attachment-version'",
            [f.workspaceId],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      await f.pool.query(
        "DELETE FROM identity_event_subjects WHERE connection_id='synthetic-denial'",
      );
      await f.pool.query(
        "DELETE FROM identity_event_connections WHERE id='synthetic-denial'",
      );
      await f.pool.end();
    }
  },
  30000,
);
