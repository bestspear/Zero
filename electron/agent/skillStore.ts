import fs from "node:fs";
import path from "node:path";
import type { SkillRecord } from "./types";

/** Threshold from architecture spec:
 *  <= 30 skills -> load Layer 2 (ultra-brief summaries) into context
 *  >  30 skills -> load ONLY Layer 1 (domains list) into context and use `skill` tool to list
 */
export const SKILL_LAYER1_THRESHOLD = 30;

/**
 * On-demand Skill Authoring Protocol.
 * ONLY injected into context when a skill-creation action is triggered in the current session.
 * Never loaded in normal conversations.
 */
export const SKILL_AUTHORING_GUIDE = [
  "## Skill Authoring Protocol (Active Only For This Session)",
  "You are creating a reusable 3-layer Skill from the user's prompt:",
  "- Layer 1 (`domain`): concise category/domain tag (e.g. `frontend`, `browser`, `devops`, `research`).",
  "- Layer 2 (`summary`): ultra-short 1-sentence description (<= 60 chars) summarizing what this skill does & when to trigger it.",
  "- Layer 3 (`content`): complete actionable skill body (triggers, concrete steps, constraints, edge cases, output format).",
  "Workflow:",
  "1. Distill the user's requirements into Layer 1 (`domain`), Layer 2 (`summary`), and Layer 3 (`content`).",
  "2. Call `skill` with `action: \"save\"`, passing `{ id, domain, summary, content }`.",
  "3. Confirm the saved skill's 3 layers concisely to the user.",
].join("\n");

export interface DomainCount {
  domain: string;
  count: number;
}

export class SkillStore {
  private filePath: string;
  private skills = new Map<string, SkillRecord>();

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, "skills.json");
    this.load();
  }

  private load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const list = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as SkillRecord[];
      if (Array.isArray(list)) {
        const now = Date.now();
        for (const item of list) {
          if (item?.id && item?.domain && item?.summary) {
            this.skills.set(item.id, {
              id: String(item.id),
              domain: String(item.domain),
              summary: String(item.summary),
              content: typeof item.content === "string" ? item.content : String(item.summary),
              createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : now,
              updatedAt: typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : now,
            });
          }
        }
      }
    } catch {
      try {
        if (fs.existsSync(this.filePath)) {
          fs.copyFileSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
        }
      } catch {
        // ignore backup failure
      }
    }
  }

  private persist(next: Map<string, SkillRecord>) {
    const arr = Array.from(next.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(arr, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
    this.skills = next;
  }

  count(): number {
    return this.skills.size;
  }

  getAll(): SkillRecord[] {
    return Array.from(this.skills.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Layer 1: Domains with counts */
  listDomains(): DomainCount[] {
    const counts = new Map<string, number>();
    for (const s of this.skills.values()) {
      counts.set(s.domain, (counts.get(s.domain) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([domain, count]) => ({ domain, count }))
      .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
  }

  /** Layer 2: Ultra-concise summaries (optionally filtered by Layer 1 domain) */
  listSummaries(domain?: string): Array<{ id: string; domain: string; summary: string }> {
    const q = domain?.trim().toLowerCase();
    return this.getAll()
      .filter((s) => !q || s.domain.toLowerCase() === q || s.domain.toLowerCase().includes(q))
      .map((s) => ({
        id: s.id,
        domain: s.domain,
        summary: s.summary,
      }));
  }

  /** Layer 3: Full skill body loaded on demand */
  getSkill(id: string): SkillRecord | null {
    return this.skills.get(id.trim()) ?? null;
  }

  saveSkill(input: {
    id?: string;
    domain: string;
    summary: string;
    content: string;
  }): SkillRecord {
    const domain = input.domain.trim().toLowerCase() || "general";
    const summary = input.summary.replace(/\s+/g, " ").trim().slice(0, 140);
    const content = input.content.trim();
    if (!summary) throw new Error("Skill Layer 2 summary is required");
    if (!content) throw new Error("Skill Layer 3 content is required");

    const explicitId = input.id?.trim();
    let id = (explicitId || `${domain}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || `skill-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    if (!explicitId) {
      while (this.skills.has(id)) {
        id = `${domain}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      }
    }

    const now = Date.now();
    const existing = this.skills.get(id);
    const record: SkillRecord = {
      id,
      domain,
      summary,
      content,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.persist(new Map(this.skills).set(id, record));
    return record;
  }

  deleteSkill(id: string): boolean {
    const next = new Map(this.skills);
    const ok = next.delete(id.trim());
    if (ok) this.persist(next);
    return ok;
  }

  /**
   * Builds the progressive-disclosure Skills section for the Context Manager.
   * Never compressed. Supports optional `domainFilter` for parent-configured subagents.
   */
  buildContextSection(domainFilter?: string[]): { text: string; layer: 1 | 2; count: number } {
    const filterSet =
      domainFilter && domainFilter.length > 0
        ? new Set(domainFilter.map((d) => d.trim().toLowerCase()).filter(Boolean))
        : null;

    const scoped = this.getAll().filter(
      (s) => !filterSet || filterSet.has(s.domain.toLowerCase())
    );
    const count = scoped.length;
    if (count === 0) {
      return {
        layer: 2,
        count: 0,
        text: filterSet
          ? `No skills in scoped domains (${Array.from(filterSet).join(", ")}).`
          : "None registered. To add a skill from user prompt, call `skill(action=\"begin_create\")` first.",
      };
    }

    if (count > SKILL_LAYER1_THRESHOLD) {
      const domainCounts = new Map<string, number>();
      for (const s of scoped) {
        domainCounts.set(s.domain, (domainCounts.get(s.domain) ?? 0) + 1);
      }
      const domains = Array.from(domainCounts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([d, c]) => `${d}(${c})`)
        .join(", ");
      return {
        layer: 1,
        count,
        text: `Domains [${count} total]: ${domains}\nUse \`skill(action="list", domain="<domain>")\` to inspect Layer-2 summaries, then \`skill(action="read", id="<id>")\` for Layer-3 instructions.`,
      };
    }

    const lines = scoped.map((s) => `- [${s.domain}] ${s.id}: ${s.summary}`);
    return {
      layer: 2,
      count,
      text: `${lines.join("\n")}\nCall \`skill(action="read", id="<id>")\` to load Layer-3 body when relevant.`,
    };
  }
}
