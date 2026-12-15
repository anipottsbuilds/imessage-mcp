import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SkillsExtension, type Skill } from "@modelcontextprotocol/server/ext/skills";

// Source-mode development needs no dist directory. Release builds always use
// the immutable catalog produced from the packaged files by build-skills.mjs.
async function loadWorkflowSkills() {
  if (import.meta.url.endsWith(".ts")) {
    const { loadSkills } = await import("@modelcontextprotocol/server/ext/skills/node");
    return {
      extension: await loadSkills(fileURLToPath(new URL("../skills/", import.meta.url)), { strict: true }),
      catchUpMarkdown: readFileSync(new URL("../skills/catch-up/SKILL.md", import.meta.url), "utf8"),
    };
  }

  const catalog = JSON.parse(readFileSync(new URL("./workflow-skills.json", import.meta.url), "utf8")) as Array<{
    entry: Skill;
    text: string;
  }>;
  const byUri = new Map(catalog.map(({ entry, text }) => [entry.uri, { entry, text }]));
  const extension = new SkillsExtension({
    strict: true,
    source: {
      async list() {
        return { skills: catalog.map(({ entry }) => entry) };
      },
      async get(uri) {
        return byUri.get(uri)?.entry;
      },
      async read(uri) {
        const record = byUri.get(uri);
        return record ? { text: record.text, mimeType: "text/markdown" } : undefined;
      },
    },
  });
  const catchUp = byUri.get("skill://catch-up/SKILL.md");
  if (!catchUp) throw new Error("Packaged catch-up skill is missing");
  return { extension, catchUpMarkdown: catchUp.text };
}

const { extension: workflowSkills, catchUpMarkdown } = await loadWorkflowSkills();
export { workflowSkills };

// The desktop bundle embeds static prompt text. Its catch-up prompt and
// prompts/get both use the same authored Markdown as Skills-capable clients.
type ManifestPrompt = { name: string; description: string; text: string };
const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { prompts: ManifestPrompt[] };
export const workflowPrompts = manifest.prompts.map(prompt => prompt.name === "catch_up"
  ? { ...prompt, text: catchUpMarkdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "").trim() }
  : prompt);
