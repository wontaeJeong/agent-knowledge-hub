import { dlopen } from "bun:ffi";

let library;
function windowsKernel() {
  library ??= dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    SetInformationJobObject: {
      args: ["ptr", "i32", "ptr", "u32"],
      returns: "i32",
    },
    QueryInformationJobObject: {
      args: ["ptr", "i32", "ptr", "u32", "ptr"],
      returns: "i32",
    },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
  });
  return library.symbols;
}

const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x0100;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

/** Only the parent owns the job handle. No IPC input is sent until this
 * returns, after the kernel has attached the trusted child to its job. */
export function boundWindowsParser(launch, limit) {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch))
    throw Error("PARSER_LIMIT");
  const kernel = windowsKernel();
  const job = kernel.CreateJobObjectW(null, null);
  if (!job) throw Error("PARSER_LIMIT");
  let closed = false;
  function closeJob() {
    if (!closed) {
      closed = true;
      kernel.CloseHandle(job);
    }
  }
  let child;
  try {
    // 64-bit Windows ABI: 64-byte BASIC_LIMIT_INFORMATION, 48-byte
    // IO_COUNTERS, then four SIZE_T fields in EXTENDED_LIMIT_INFORMATION.
    const limits = Buffer.alloc(144);
    const flags =
      JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    limits.writeUInt32LE(flags, 16);
    limits.writeBigUInt64LE(BigInt(limit), 112);
    if (
      !kernel.SetInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        limits,
        limits.length,
      )
    )
      throw Error("PARSER_LIMIT");
    // Read the policy back from the kernel before allowing a parser to start.
    limits.fill(0);
    if (
      !kernel.QueryInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        limits,
        limits.length,
        null,
      ) ||
      (limits.readUInt32LE(16) & flags) !== flags ||
      limits.readBigUInt64LE(112) !== BigInt(limit)
    )
      throw Error("PARSER_LIMIT");
    child = launch();
    child.once("exit", closeJob);
    child.once("close", closeJob);
    if (!child.pid) throw Error("PARSER_LIMIT");
    const processHandle = kernel.OpenProcess(
      PROCESS_SET_QUOTA | PROCESS_TERMINATE,
      0,
      child.pid,
    );
    if (!processHandle) throw Error("PARSER_LIMIT");
    try {
      if (!kernel.AssignProcessToJobObject(job, processHandle))
        throw Error("PARSER_LIMIT");
    } finally {
      kernel.CloseHandle(processHandle);
    }
    return child;
  } catch (error) {
    // Spawn errors can be delivered asynchronously even after we reject setup.
    child?.once("error", () => {});
    try {
      child?.kill("SIGKILL");
    } finally {
      closeJob();
    }
    throw error;
  }
}
