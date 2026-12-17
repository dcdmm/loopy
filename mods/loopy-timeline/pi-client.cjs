// Invoked by Herdr with node -e on the terminal's machine. No network ports,
// terminal input, session log scan, or prompt text in the command line.
const { readFileSync } = require("node:fs");
const { connect } = require("node:net");
const { homedir } = require("node:os");
const { join } = require("node:path");

const [, id, pid, request] = process.argv;
if (!/^t[0-9a-z]+$/i.test(id)) process.exit(1);
const dir = join(homedir(), ".pi", "agent", "loopy-timeline");
let info;
try {
  info = JSON.parse(readFileSync(join(dir, id + ".json"), "utf8"));
} catch { process.exit(1); }
if (!/^[a-f0-9-]{36}$/.test(info.session) || (+pid && info.pid !== +pid)) process.exit(1);
const path = process.platform === "win32" ? "\\\\.\\pipe\\loopy-" + info.session : join(dir, info.session);
const socket = connect(path, () => socket.write(request + "\n"));
socket.setTimeout(1500, () => socket.destroy());
socket.on("error", () => { process.exitCode = 1; });
socket.pipe(process.stdout);
