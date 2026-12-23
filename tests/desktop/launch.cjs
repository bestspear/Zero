// Launch the production entry with a disposable profile. Never use the developer's real Zero data.
const { app, Notification } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const root = process.env.ZERO_E2E_ROOT;
if (!root || !fs.existsSync(path.join(root, ".test-profile"))) throw new Error("Missing test profile");
// Exercise playback without sending test sounds or banners to the developer.
app.commandLine.appendSwitch("mute-audio");
Notification.isSupported = () => false;
app.setPath("appData", root);
app.setPath("userData", path.join(root, "Zero"));
app.setPath("sessionData", path.join(root, "Zero"));
process.chdir(path.join(root, process.env.ZERO_E2E_WORKSPACE === "workspace-next" ? "workspace-next" : "workspace"));
const bundle = process.env.ZERO_E2E_ASAR;
require(bundle ? path.join(bundle, "dist-electron/main.cjs") : "../../dist-electron/main.cjs");
