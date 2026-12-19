import { useState } from "react";
import { ListFilter } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { Mailbox, TagDoc } from "@/lib/api";
import { useI18n } from "@/i18n/context";
import { useMembers } from "@/model/thread";
import type { ListFilters } from "@/model/threads";

export function MailboxFilters({
  mailbox,
  tags,
  filters,
  change,
}: {
  mailbox: Mailbox;
  tags: TagDoc[];
  filters: ListFilters;
  change: (next: ListFilters) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { members } = useMembers(open && !mailbox.personal ? mailbox.name : null);
  const count = Object.values(filters).filter((x) => x !== undefined).length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant={count ? "secondary" : "ghost"} size="sm" aria-label={t("threads.filters")}>
          <ListFilter aria-hidden="true" />
          {count || null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="grid w-64 gap-4 text-sm" aria-label={t("threads.filters")}>
        <label className="flex items-center justify-between">
          {t("account.unread")}
          <Switch checked={!!filters.unread} onCheckedChange={(v) => change({ ...filters, unread: v || undefined })} />
        </label>
        {!mailbox.personal && (
          <label className="grid min-w-0 gap-1">
            {t("account.assignee")}
            <select
              className="h-9 w-full rounded-md border bg-background px-2"
              value={JSON.stringify(filters.assignee) ?? ""}
              onChange={(e) => change({ ...filters, assignee: e.target.value ? (JSON.parse(e.target.value) as string | null) : undefined })}
            >
              <option value="">{t("account.all")}</option>
              <option value="null">{t("folders.unassigned")}</option>
              {members.map((m) => (
                <option key={m.userId} value={JSON.stringify(m.userId)}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {(tags.length > 0 || filters.tag) && (
          <label className="grid min-w-0 gap-1">
            {t("account.tag")}
            <select
              className="h-9 w-full rounded-md border bg-background px-2"
              value={filters.tag ?? ""}
              onChange={(e) => change({ ...filters, tag: e.target.value || undefined })}
            >
              <option value="">{t("account.all")}</option>
              {tags.map((tag) => (
                <option key={tag._id} value={tag._id}>
                  {tag.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <Button size="sm" variant="outline" disabled={!count} onClick={() => change({})}>
          {t("account.clear")}
        </Button>
      </PopoverContent>
    </Popover>
  );
}
