import { ipcMain } from "electron";
import { z } from "zod";
import { createClient } from "../storage/supabase-client.js";
import {
  saveSecrets,
  loadSecrets,
  loadFullSecrets,
  clearSecrets,
} from "../secrets.js";
import type { Secrets } from "../types.js";

const SecretsSchema = z.object({
  url: z.string().url().optional(),
  anonKey: z.string().min(10).optional(),
  chatWebhookUrl: z
    .string()
    .url()
    .startsWith("https://chat.googleapis.com/")
    .optional(),
});

export function registerSecretsIpc() {
  ipcMain.handle("secrets:save", async (_e, raw) => {
    const parsed = SecretsSchema.parse(raw);
    // 넘어온 값만 바꾸고 나머지는 저장된 값을 지킨다
    const saved = (await loadFullSecrets()) ?? { url: "", anonKey: "" };
    const toSave: Secrets = { ...saved, ...parsed };
    await saveSecrets(toSave);
    return { ok: true };
  });

  ipcMain.handle("secrets:load", async () => {
    return await loadSecrets();
  });

  ipcMain.handle("secrets:clear", async () => {
    await clearSecrets();
    return { ok: true };
  });

  // 넘어온 값이 있으면 저장하기 전에 그 값으로 확인한다
  ipcMain.handle("crawler:test-connection", async (_e, raw) => {
    const typed = SecretsSchema.pick({ url: true, anonKey: true }).parse(raw ?? {});
    const secrets = { url: "", anonKey: "", ...(await loadFullSecrets()), ...typed };
    if (!secrets.url || !secrets.anonKey)
      return { ok: false, error: "주소와 키를 모두 넣어 주세요" };

    const TIMEOUT_MS = 8000;
    const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
      new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error(`타임아웃 (${ms}ms 초과)`)),
          ms
        );
        promise.then(
          (v) => {
            clearTimeout(t);
            resolve(v);
          },
          (e) => {
            clearTimeout(t);
            reject(e);
          }
        );
      });

    try {
      const client = createClient(secrets.url, secrets.anonKey);
      // v3: 데이터는 raw_places 에 저장되므로 raw_places 존재 + 권한만 확인한다.
      const probe = async () =>
        await client.from("raw_places").select("id").limit(1);
      const { error } = await withTimeout(probe(), TIMEOUT_MS);
      if (error) {
        return {
          ok: false,
          error: error.message,
          code: (error as { code?: string }).code,
        };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
}
