import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { fetchSkills, type Skill } from "../../api";
import { SettingsSection } from "./SettingsSection";
import { settingsSectionAnchor } from "./settings-layout";
import SkillDetailDialog from "./SkillDetailDialog";
import { DS, cx } from "../../design/tokens";
import { Badge, Button, Details, EmptyHint, MetaLine, Notice, TextInput } from "../../design/primitives";
import { queryKeys } from "../../queryClient";
import { describePlaybook } from "../../../shared/workflow-vocabulary.js";
import { groupSkills, isCustomizedSkill, skillKindLabel, skillSourceLabel, skillUsageLabel } from "../../lib/skills";

function SkillRow({ skill, onOpen }: { skill: Skill; onOpen: () => void }) {
  const kindLabel = skillKindLabel(skill);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cx(DS.row.base, DS.row.touch, DS.row.interactive, "gap-2.5 py-2")}
    >
      <ChevronRight size={13} aria-hidden="true" className={DS.row.chevron} />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate font-medium text-text-primary">{skill.label ?? skill.name}</span>
          <Badge>{skillSourceLabel(skill)}</Badge>
          {kindLabel && <Badge>{kindLabel}</Badge>}
          {isCustomizedSkill(skill) && <Badge tone="info">Customized</Badge>}
        </span>
        {skill.description && (
          <span className="block truncate text-xs text-text-secondary" title={skill.description}>{skill.kind === "playbook" ? describePlaybook(skill.description) : skill.description}</span>
        )}
        <MetaLine items={[
          skill.roles.length > 0 && `Fills ${skill.roles.join(", ")}`,
          skill.extends.length > 0 && `Extends ${skill.extends.join(", ")}`,
          skillUsageLabel(skill),
        ]} />
      </span>
    </button>
  );
}

function SkillGroup({ label, skills, open, onOpen }: {
  label: string;
  skills: Skill[];
  open: boolean;
  onOpen: (id: string) => void;
}) {
  if (skills.length === 0) return null;
  return (
    <Details label={label} detail={String(skills.length)} open={open || undefined}>
      <div className={DS.surface.divided}>
        {skills.map((skill) => <SkillRow key={skill.id} skill={skill} onOpen={() => onOpen(skill.id)} />)}
      </div>
    </Details>
  );
}

function matchesFilter(skill: Skill, words: readonly string[]): boolean {
  const text = [skill.label, skill.name, skill.description].filter(Boolean).join(" ").toLowerCase();
  return words.every((word) => text.includes(word));
}

export function SkillsSection() {
  const queryClient = useQueryClient();
  const skillsQuery = useQuery({ queryKey: queryKeys.skills, queryFn: fetchSkills });
  const [openId, setOpenId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const filtering = words.length > 0;
  const shown = (skillsQuery.data ?? []).filter((skill) => !filtering || matchesFilter(skill, words));
  const groups = groupSkills(shown);
  const reload = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.skills });
    void queryClient.invalidateQueries({ queryKey: queryKeys.playbooks });
  };

  return (
    <SettingsSection id={settingsSectionAnchor("skills")} title="Skills" description="Changes apply to new sessions.">
      {skillsQuery.error && (
        <Notice
          tone="danger"
          className="mb-2"
          title="Skills could not load"
          action={<Button size="sm" onClick={() => void skillsQuery.refetch()}>Retry</Button>}
        >
          {skillsQuery.error instanceof Error ? skillsQuery.error.message : String(skillsQuery.error)}
        </Notice>
      )}
      {skillsQuery.isLoading && <p role="status" className={DS.field.help}>Loading skills…</p>}
      {skillsQuery.data && skillsQuery.data.length === 0 && <EmptyHint>No skills.</EmptyHint>}
      {skillsQuery.data && skillsQuery.data.length > 0 && (
        <TextInput
          type="search"
          aria-label="Filter skills"
          placeholder="Filter skills"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className="mb-2"
        />
      )}
      {filtering && shown.length === 0 && <EmptyHint>No skills match.</EmptyHint>}
      <div className="space-y-1">
        <SkillGroup label="Playbooks" skills={groups.playbooks} open={filtering} onOpen={setOpenId} />
        <SkillGroup label="Helpers" skills={groups.helpers} open={filtering} onOpen={setOpenId} />
        <SkillGroup label="Other skills" skills={groups.other} open={filtering} onOpen={setOpenId} />
      </div>
      {openId && <SkillDetailDialog skillId={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </SettingsSection>
  );
}
