import { z } from "zod";

export const guestFilePath = z.string().trim().min(1).max(240);
export const guestFileText = z.string().max(65_536);
export const guestWorkspaceInputs = {
  "browser-read": z.object({ url: z.string().trim().min(1).max(2048).optional() }).strict(),
  "files-list": z.object({ path: guestFilePath.optional() }).strict(),
  "file-read": z.object({ path: guestFilePath }).strict(),
  "file-write": z.object({ path: guestFilePath, text: guestFileText }).strict(),
};
export const guestBrowserPage = z.object({
  url: z.string(),
  title: z.string(),
  text: z.string(),
  truncated: z.boolean().optional(),
});

export interface GuestFileEntry {
  path: string;
  size: number;
  directory?: boolean;
}
