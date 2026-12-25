# Electron Legacy 44.13.1（Windows 32 位经典版运行时）

栖鸟 Windows 经典版使用第三方兼容运行时 **Electron Legacy**（上游项目 Alex313031/electron-legacy），
本文件记录版本、来源、完整性校验值与许可证，便于发布物追溯。

- 上游项目：https://github.com/Alex313031/electron-legacy
- 发布版本：`v44.13.1`
- 运行时：`electron-v44.13.1-win32-ia32.zip`（win32-ia32，供 Windows XP SP3 / Windows 7 32 位使用）
- 上游 zip SHA-256：`2babc330c38f3745b066ebe30d4a2288071a70ebed95e612a45b1f567810e061`
- 解压目录（构建机缓存，不进入 git）：`run/electron-legacy/44.13.1-ia32/`
- 解压目录内关键二进制 SHA-256（`scripts/build-classic.cjs` 构建前强制校验）：
  - `electron.exe`：`797d5fde179bf4d8f3dc5d5358afc06c2a25b80b982aa54de9a65f1590829bc5`
  - `winwrap.dll`：`cc59f286beeda9b5461df4cea9c1097421550ed8d11101ab702fa4d4f91efe75`
- 许可证：**BSD 3-Clause**，完整文本见同目录 `Electron-Legacy-LICENSE.md`。
  - 上游仓库默认分支的 `LICENSE.md`；版权声明：Alexander Frick（alex313031）、e3kskoy7wqk。
  - 上游运行时包内同时保留 Electron 自身的 `LICENSE`（MIT 风格，含 Electron contributors /
    Alex313031 / GitHub Inc. 版权）与 `LICENSES.chromium.html`（Chromium 及其依赖许可证）；
    经典版安装目录中这些文件与 Electron Legacy 的 BSD 许可证并列保留。

> 149 MB 的运行时目录与 zip 不提交到 git；需要重新构建时按 README「经典版（32 位）构建」
> 的说明准备到 `run/electron-legacy/44.13.1-ia32/`。`build-classic.cjs` 会在打包前校验
> `version`、32 位 PE 架构以及上述两个二进制 SHA-256，校验失败直接中止。
