import type { FileAttachment } from "../../shared/attachments.ts";
import { formatBytes } from "../lib/systemReport.ts";

export function HomeFileLabel({ file }: { file: Pick<FileAttachment, "name" | "size"> }) {
  return <span className="home-file-label">
    <span className="home-file-name" title={file.name}>{file.name}</span>
    <span>{formatBytes(file.size)}</span>
  </span>;
}
