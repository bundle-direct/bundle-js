/**
 * files upload v2, as @slack/web-api's filesUploadV2: for each file, files.getUploadURLExternal → POST the bytes to
 * `upload_url` → one files.completeUploadExternal that shares them all in a channel (or a thread).
 *
 *   await bundle.filesUploadV2({ channel_id, file: bytes, filename: "report.pdf", initial_comment: "Q3" });
 *   await bundle.filesUploadV2({ channel_id, file_uploads: [{ file: a, filename: "a.png" }, { content: "hi", filename: "b.txt" }] });
 */
import { HttpError, RequestError } from "./errors.ts";
import type { FilesCompleteUploadExternalResponse } from "./generated/types.gen.ts";
import type { CallOptions } from "./methods.gen.ts";

/** One file: its bytes (`file`) or its text (`content`). */
export interface FileUpload {
  file?: Uint8Array | ArrayBuffer | Blob;
  content?: string;
  filename: string;
  /** Shown instead of the name. */
  title?: string;
  /** A description of an image. */
  alt_txt?: string;
}

export type FilesUploadV2Arguments = (FileUpload | { file_uploads: FileUpload[] }) &
  CallOptions & {
    channel_id: string;
    /** The message's text. */
    initial_comment?: string;
    /** Share them in this message's thread. */
    thread_ts?: string;
  };

interface Caller {
  apiCall(method: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  readonly uploadFetch: typeof fetch;
}

export async function filesUploadV2(client: Caller, args: FilesUploadV2Arguments): Promise<FilesCompleteUploadExternalResponse> {
  const { channel_id, initial_comment, thread_ts, token } = args;
  const uploads: FileUpload[] = "file_uploads" in args ? args.file_uploads : [args];
  if (!uploads.length || uploads.length > 10) throw new TypeError("filesUploadV2: 1 to 10 files");
  const files = await Promise.all(
    uploads.map(async (u) => {
      const bytes = await toBytes(u);
      const { upload_url, file_id } = (await client.apiCall("files.getUploadURLExternal", {
        filename: u.filename,
        length: bytes.byteLength,
        ...(u.alt_txt ? { alt_txt: u.alt_txt } : {}),
        ...(token ? { token } : {}),
      })) as { upload_url: string; file_id: string };
      // The URL is the credential: no Authorization header.
      let res: Response;
      try {
        res = await client.uploadFetch(upload_url, { method: "POST", body: bytes as BodyInit, headers: { "Content-Type": "application/octet-stream" } });
      } catch (err) {
        throw new RequestError(err);
      }
      if (!res.ok) throw new HttpError(res.status, res.statusText, await res.text().catch(() => undefined), res.headers);
      return { id: file_id, ...(u.title ? { title: u.title } : {}) };
    }),
  );
  return (await client.apiCall("files.completeUploadExternal", {
    files,
    channel_id,
    ...(initial_comment ? { initial_comment } : {}),
    ...(thread_ts ? { thread_ts } : {}),
    ...(token ? { token } : {}),
  })) as unknown as FilesCompleteUploadExternalResponse;
}

async function toBytes(u: FileUpload): Promise<Uint8Array> {
  if (u.content !== undefined) return new TextEncoder().encode(u.content);
  if (u.file instanceof Uint8Array) return u.file;
  if (u.file instanceof ArrayBuffer) return new Uint8Array(u.file);
  if (u.file && typeof (u.file as Blob).arrayBuffer === "function") return new Uint8Array(await (u.file as Blob).arrayBuffer());
  throw new TypeError(`filesUploadV2: ${u.filename} has neither file nor content`);
}
