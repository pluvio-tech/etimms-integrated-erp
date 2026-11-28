import fs from "fs";
import path from "path";
import { execSync } from "child_process";

const root = process.cwd();
const apiDir = path.join(root, "src", "app", "api");
const backupDir = path.join(root, "_api_node_only");

let moved = false;
try {
  if (fs.existsSync(apiDir)) {
    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    fs.renameSync(apiDir, backupDir);
    moved = true;
  }

  console.log("Building static Next.js frontend export for Cloudflare Pages (out/)...");
  execSync("npx next build", {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, NEXT_OUTPUT: "export" },
  });
} finally {
  if (moved && fs.existsSync(backupDir)) {
    fs.renameSync(backupDir, apiDir);
    console.log("Restored src/app/api cleanly.");
  }
}
