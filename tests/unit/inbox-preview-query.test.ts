import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { conversationSearchWhere, previewSql } from "@/server/inbox/queries";

const dialect = new PgDialect();
const flat = (text: string) => text.replace(/\s+/g, " ");

/**
 * `message_org_conv_idx` es (organization_id, conversation_id, created_at): sin
 * la empresa en el WHERE la vista previa no puede saltar directo al último
 * mensaje, y la búsqueda de la Bandeja la corre por CADA conversación.
 */
describe("vista previa del último mensaje", () => {
  const byOrg = `m.organization_id = "conversation"."organization_id"`;
  const byConversation = `m.conversation_id = "conversation"."id"`;

  it("filtra por empresa y conversación", () => {
    const { sql } = dialect.sqlToQuery(previewSql);
    expect(flat(sql)).toContain(`${byOrg} and ${byConversation}`);
  });

  it("la búsqueda usa la misma vista previa y el término va como parámetro", () => {
    const query = dialect.sqlToQuery(conversationSearchWhere(" cabaña ")!);
    expect(flat(query.sql)).toContain(`${byOrg} and ${byConversation}`);
    expect(query.sql).not.toContain("cabaña");
    expect(query.params).toContain("%cabaña%");
  });
});
