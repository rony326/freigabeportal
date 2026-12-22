// Audit-Einträge des Chat-Kanals (Spec §8). Nur IDs, Status und Codes -- nie Namen, Token oder Nachrichteninhalte.
import { currentAuditActor } from './auditContext.js';

/** Schreibt einen Audit-Eintrag zum Objekt 'chat' (objektId = Personen-ID oder chat_log-ID). */
export function schreibeChatAudit(db, objektId, aktion, nachher) {
  const actor = currentAuditActor();
  db.prepare(`INSERT INTO audit_ereignisse (zeitpunkt, person_id, person_name, objekt, objekt_id, aktion, nachher)
    VALUES (?, ?, ?, 'chat', ?, ?, ?)`).run(new Date().toISOString(), String(actor.id), String(actor.name), String(objektId), aktion, JSON.stringify(nachher));
}
