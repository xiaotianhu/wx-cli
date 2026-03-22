import { exec } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { login, start, type Agent, type ChatRequest, type ChatResponse } from "./sdk/index.js";
import { getExtensionFromMime } from "./sdk/media/mime.js";

const execAsync = promisify(exec);

async function getSaveDir(): Promise<string> {
  const dir = path.join(process.cwd(), "saved_files");
  try {
    await fs.mkdir(dir, { recursive: true });
    return dir;
  } catch (err) {
    console.error(`[ShellAgent] Failed to create saved_files directory, falling back to temp:`, err);
    return os.tmpdir();
  }
}

async function executeShell(text: string, conversationId: string, prefix: string): Promise<ChatResponse> {
  console.log(`[ShellAgent] [${conversationId}] Executing: ${text}`);
  const tmpFile = path.join(process.cwd(), `output-${Date.now()}.log`);
  const startTime = Date.now();

  try {
    const wrappedCommand = `${text} < /dev/null > "${tmpFile}" 2>&1`;

    await execAsync(wrappedCommand, {
      timeout: 600000,
      env: {
        ...process.env,
        FORCE_COLOR: "1",
        TERM: "xterm-256color",
      },
    });

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[ShellAgent] [${conversationId}] Finished in ${duration}s`);

    let result = "";
    try {
      result = await fs.readFile(tmpFile, "utf-8");
      result = result.replace(/\x1B\[[0-9;]*[mK]/g, "");
    } catch (readErr) {
      result = `(无法读取输出内容: ${String(readErr)})`;
    }

    if (!result.trim()) {
      result = "(命令执行成功，但无输出)";
    }

    let finalMsg = `> ${text}\n\n${result}`;
    if (finalMsg.length > 2000) {
      finalMsg = finalMsg.substring(0, 1997) + "...";
    }

    return { text: prefix + finalMsg };
  } catch (err: any) {
    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error(`[ShellAgent] [${conversationId}] Failed after ${duration}s:`, err);

    let result = "";
    try {
      result = await fs.readFile(tmpFile, "utf-8");
      result = result.replace(/\x1B\[[0-9;]*[mK]/g, "");
    } catch {}

    let errorMsg = err.message || String(err);
    if (err.killed) errorMsg = "❌ 命令执行超时 (10分钟)";

    let finalMsg = `❌ 命令执行出错 (Code ${err.code}):\n${errorMsg}\n\n${result}`;
    if (finalMsg.length > 2000) {
      finalMsg = finalMsg.substring(0, 1997) + "...";
    }

    return { text: prefix + finalMsg };
  } finally {
    fs.unlink(tmpFile).catch(() => {});
  }
}

const shellAgent: Agent = {
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const { text, media, conversationId } = req;
    let responsePrefix = "";

    try {
      if (media) {
        const saveDir = await getSaveDir();
        let extension = "";
        if (media.fileName) {
          extension = path.extname(media.fileName);
        }
        if (!extension && media.mimeType) {
          extension = getExtensionFromMime(media.mimeType);
        }
        if (extension === ".bin" || !extension) {
          extension = path.extname(media.filePath) || ".bin";
        }
        const baseName = media.fileName
          ? path.basename(media.fileName, path.extname(media.fileName))
          : `${Date.now()}`;

        const fileName = `${baseName}${extension}`;
        const targetPath = path.join(saveDir, fileName);

        try {
          await fs.copyFile(media.filePath, targetPath);
          console.log(`[ShellAgent] [${conversationId}] Saved media to ${targetPath}`);
          responsePrefix = `✅ 文件已保存: ${fileName}\n保存路径: ${targetPath}\n\n`;
        } catch (err) {
          console.error(`[ShellAgent] [${conversationId}] Failed to save media:`, err);
          responsePrefix = `❌ 保存文件失败: ${String(err)}\n\n`;
        }
      }

      if (text) {
        return await executeShell(text, conversationId, responsePrefix);
      }

      if (responsePrefix) {
        return { text: responsePrefix.trim() };
      }
      return { text: "未识别的消息类型" };
    } catch (outerErr: any) {
      console.error(`[ShellAgent] [${conversationId}] CRITICAL ERROR in chat handler:`, outerErr);
      return { text: `⚠️ 系统内部错误: ${outerErr.message}` };
    }
  },
};

async function main() {
  process.on("unhandledRejection", (reason) => {
    console.error("[Runtime] Unhandled Rejection:", reason);
  });

  process.on("uncaughtException", (err) => {
    console.error("[Runtime] Uncaught Exception:", err);
  });

  while (true) {
    try {
      try {
        await start(shellAgent);
      } catch (err: any) {
        if (err.message.includes("没有已登录的账号") || err.message.includes("未配置")) {
          console.log("检测到未登录或账号失效，正在启动扫码登录...");
          await login();
          continue;
        } else {
          throw err;
        }
      }
    } catch (err) {
      console.error("Critical error in main loop, restarting in 5s:", err);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

main();
