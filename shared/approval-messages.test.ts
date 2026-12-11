import { expect, it } from "bun:test";
import { approvalTemplates } from "./approval-messages.ts";
import { KANBAN_JA as ja } from "../src/lib/i18n/kanban.ja.ts";
import { KANBAN_KO as ko } from "../src/lib/i18n/kanban.ko.ts";
import { KANBAN_ZH as zh } from "../src/lib/i18n/kanban.zh.ts";

it("keeps server approval templates identical to the Web translations", () => {
  for (const [locale, dictionary] of [["ja", ja], ["ko", ko], ["zh", zh]] as const) {
    approvalTemplates.en.forEach((key, index) => expect(dictionary[key]).toBe(approvalTemplates[locale][index]));
  }
});
