import React from "react";

/** Lines added and removed, in the diff's colours: "+3 −1". A side with nothing is faint. */
export default function Stat({ file }: { file: { additions: number; deletions: number; binary?: boolean } }) {
  if (file.binary) return <span className="code-stat code-stat--binary">binary</span>;
  return (
    <span className="code-stat" aria-label={`${file.additions} added, ${file.deletions} removed`}>
      <span className={file.additions > 0 ? "code-stat-add" : "code-stat-none"}>+{file.additions}</span>
      <span className={file.deletions > 0 ? "code-stat-del" : "code-stat-none"}>−{file.deletions}</span>
    </span>
  );
}
