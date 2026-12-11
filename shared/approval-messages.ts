export type ApprovalDecision = "approve" | "hold";
export type ApprovalLocale = "en" | "ja" | "ko" | "zh";
export const approvalTemplates = {
  "en": [
    "[{project}] Approve {title}",
    "[{project}] Hold {title}",
    "I approve ({request})",
    "Please hold ({request})"
  ],
  "ja": [
    "[{project}] {title} を承認",
    "[{project}] {title} は保留",
    "承認します（{request}）",
    "保留します（{request}）"
  ],
  "ko": [
    "[{project}] {title} 승인",
    "[{project}] {title} 보류",
    "승인합니다 ({request})",
    "보류해 주세요 ({request})"
  ],
  "zh": [
    "[{project}] 批准 {title}",
    "[{project}] 暂缓 {title}",
    "我批准（{request}）",
    "请暂缓（{request}）"
  ]
} as const;
export function approvalMessage(kind: "card" | "pane", decision: ApprovalDecision, locale: ApprovalLocale, values: { project?: string; title?: string; request?: string }): string {
  const template = approvalTemplates[locale][(kind === "pane" ? 2 : 0) + (decision === "hold" ? 1 : 0)]!;
  return template.replace(/\{(project|title|request)\}/g, (_, key: keyof typeof values) => values[key] ?? "");
}
