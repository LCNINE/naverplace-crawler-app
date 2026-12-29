import { ipcMain } from "electron";
import { z } from "zod";
import { getOptions, setOptions } from "../storage/prefs.repo.js";

const OptionsSchema = z
  .object({ headful: z.boolean(), collectMenu: z.boolean() })
  .partial()
  .strict();

export function registerPrefsIpc() {
  ipcMain.handle("prefs:get", () => getOptions());
  ipcMain.handle("prefs:setOptions", (_e, raw) => setOptions(OptionsSchema.parse(raw)));
}
