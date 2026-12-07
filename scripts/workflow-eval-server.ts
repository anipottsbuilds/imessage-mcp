import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { addSharedMembership, createFixture, seedCatchUpEvidence } from "../tests/fixture.js";

const scenario = process.argv[2];
if (process.argv.length !== 3 || (scenario !== "find-it" && scenario !== "catch-up")) {
  throw new Error("Usage: node --import tsx scripts/workflow-eval-server.ts <find-it|catch-up>");
}

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
if (!existsSync(cli)) throw new Error("Run npm run build before starting the synthetic workflow server.");

const fixture = createFixture();
try {
  if (scenario === "find-it") addSharedMembership(fixture.databasePath);
  else seedCatchUpEvidence(fixture.databasePath);
  const child = spawn(process.execPath, [
    cli, "--transport", "stdio", "--database", fixture.databasePath, "--contacts", "none", "--privacy", "full",
  ], {
    env: { ...process.env, IMESSAGE_UPDATE_CHECK: "0", IMESSAGE_CACHE: "0", IMESSAGE_WARM_SEARCH: "0" },
    stdio: "inherit",
  });

  const terminate = () => { child.kill("SIGTERM"); };
  const interrupt = () => { child.kill("SIGINT"); };
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code ?? 1));
    });
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
  }
} finally {
  fixture.cleanup();
}
