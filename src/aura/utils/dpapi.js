const path = require("path");
const childProc = require("child_process");

// CurrentUser DPAPI works in both main and renderer processes, including startup.
// Send credentials over stdin, never interpolate them into command arguments.
const getDpapiCommand = (protect, entropy) => {
  if (process.platform !== "win32" || !process.env.SystemRoot) {
    throw new Error("Windows DPAPI is required for credential storage");
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
    `$result = [Security.Cryptography.ProtectedData]::${protect ? "Protect" : "Unprotect"}($data, ${entropy ? `[Convert]::FromBase64String('${Buffer.from(entropy).toString("base64")}')` : "$null"}, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($result))",
  ].join("; ");
  return {
    file: path.join(
      process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"
    ),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
  };
};

const parseDpapiOutput = (output) => {
  const encoded = output.trim();
  if (!encoded || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error("Invalid DPAPI response");
  }
  return Buffer.from(encoded, "base64");
};

const runDpapiSync = (data, protect) => {
  const { file, args } = getDpapiCommand(protect);
  try {
    return parseDpapiOutput(
      childProc.execFileSync(file, args, {
        input: data.toString("base64"),
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
  } catch {
    throw new Error("DPAPI credential operation failed");
  }
};

const runDpapi = (data, protect, entropy) => {
  const { file, args } = getDpapiCommand(protect, entropy);
  return new Promise((resolve, reject) => {
    const child = childProc.execFile(
      file, args,
      { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return reject(new Error("DPAPI credential operation failed"));
        try {
          resolve(parseDpapiOutput(stdout));
        } catch (err) {
          reject(err);
        }
      }
    );
    child.stdin.on("error", () => {
      reject(new Error("DPAPI credential input failed"));
    });
    child.stdin.end(data.toString("base64"));
  });
};

module.exports = { runDpapi, runDpapiSync, parseDpapiOutput };
