import { customAlphabet } from "nanoid";

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
const nano = customAlphabet(alphabet, 20);

const prefixes = {
  organization: "org",
  member: "mem",
  contact: "ct",
  conversation: "cv",
  message: "msg",
  lead: "ld",
  stage: "stg",
  credentials: "cred",
  aiCredentials: "aic",
  agentProfile: "agp",
  kbEntry: "kb",
  template: "tpl",
  templateMedia: "tm",
  testRun: "run",
  testCase: "case",
  campaign: "cmp",
  campaignRecipient: "cr",
  initiatedSend: "isnd",
  sendSettings: "ss",
  pipelineSettings: "pls",
  calendarIntegration: "cint",
  appointment: "apt",
  apiKey: "ak",
  apiRequest: "areq",
  agentChange: "chg",
  messageMedia: "mm",
  mcpIntegration: "mint",
  mcpToolCall: "mcall",
  historyImport: "hi",
  instagramIntegration: "igint",
  instagramCommentRule: "igrule",
  instagramCommentEvent: "igcev",
  instagramEntryLink: "iglink",
  meliIntegration: "mli",
  meliListing: "mll",
  conversationEvent: "ev",
  sheetsIntegration: "shint",
  sheetSource: "shsrc",
  paymentReceipt: "prc",
  assistantClient: "acl",
  assistantGrant: "agr",
  assistantAccessLog: "alog",
  agentFollowUp: "fu",
  contactOriginRule: "orr",
  adTagRule: "atr",
  quickReply: "qr",
  attentionWait: "aw",
  attentionSettings: "as",
  icalIntegration: "ici",
  icalUnit: "icu",
} as const;

export type IdKind = keyof typeof prefixes;

export function newId(kind: IdKind): string {
  return `${prefixes[kind]}_${nano()}`;
}
