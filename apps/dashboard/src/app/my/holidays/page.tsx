"use client";

import { useState } from "react";
import { todayIn, type HolidayCalendarEntry } from "@workfolio/shared";
import { DataTable, EmptyState, PageHeader, StatusBadge } from "@/components/kit";
import { UpdatedAt, useApi, useMe } from "@/components/my-ui";
import { Card, secondaryButtonClass } from "@/components/ui";
import { Loaded } from "../_components/states";

const weekday = (date: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
const longDate = (date: string) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

/** The organisation's holidays for a year (read-only; managed by administrators). */
export default function MyHolidaysPage() {
  const me = useMe();
  const today = todayIn(me.timezone);
  const [year, setYear] = useState(() => Number(today.slice(0, 4)));
  const list = useApi<HolidayCalendarEntry[]>(`/holidays/calendar?year=${year}`);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Holidays" description="Your organisation's holidays. They use no leave balance. Administrators manage this list." />
      <Card
        title={`Holidays in ${year}`}
        actions={
          <div className="flex items-center gap-2">
            {list.load.state === "ready" && <UpdatedAt at={list.load.at} />}
            <button type="button" className={`${secondaryButtonClass} px-2 py-1`} aria-label="Previous year" onClick={() => setYear((y) => y - 1)}>‹</button>
            <button type="button" className={`${secondaryButtonClass} px-2 py-1`} aria-label="Next year" onClick={() => setYear((y) => y + 1)}>›</button>
          </div>
        }
      >
        <Loaded load={list.load} reload={list.reload} label="holidays">
          {(rows) =>
            rows.length === 0 ? (
              <EmptyState title={`No holidays listed for ${year}.`} hint="Ask an administrator if you expected some." />
            ) : (
              <DataTable label={`Holidays in ${year}`} head={["#", "Holiday", "Date", "Day", ""]}>
                {rows.map((h, i) => (
                  <tr key={h.date} className={h.date < today ? "text-muted" : undefined}>
                    <td className="tabular-nums">{i + 1}</td>
                    <td>{h.name}</td>
                    <td className="whitespace-nowrap tabular-nums">{longDate(h.date)}</td>
                    <td>{weekday(h.date)}</td>
                    <td>{h.date === today ? <StatusBadge tone="info">Today</StatusBadge> : h.date > today ? <StatusBadge tone="success">Upcoming</StatusBadge> : null}</td>
                  </tr>
                ))}
              </DataTable>
            )
          }
        </Loaded>
      </Card>
    </div>
  );
}
