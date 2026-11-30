const { execFileSync } = require("node:child_process");
const { join } = require("node:path");

// Apple 인증서가 없으면 Electron 원본 서명이 깨진 채 남아 애플 실리콘에서 "손상됨"으로 막힌다.
exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== "darwin") return;

  const appPath = join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`
  );
  const run = (args) => execFileSync("codesign", args, { stdio: "inherit" });

  run(["--force", "--deep", "--sign", "-", appPath]);
  run(["--verify", "--deep", "--strict", appPath]);
};
