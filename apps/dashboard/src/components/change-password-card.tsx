"use client";

import { useState, type FormEvent } from "react";
import { PASSWORD_MAX, PASSWORD_MIN, changePasswordSchema } from "@workfolio/shared";
import { Card, Field, buttonClass, inputClass, Notice } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

/** What the form asks the API, or why it refuses before asking. */
export function checkPasswordForm(current: string, next: string, confirm: string): { error: string } | { body: { currentPassword: string; newPassword: string } } {
  if (next !== confirm) return { error: "The new passwords do not match." };
  const check = changePasswordSchema.safeParse({ currentPassword: current, newPassword: next });
  return check.success ? { body: check.data } : { error: check.error.issues[0]!.message };
}

/** The signed-in account changes its own password (current one required). Other sign-ins end; this one stays. */
export function ChangePasswordCard() {
  const [state, setState] = useState<"idle" | "pending">("idle");
  const [result, setResult] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formEl = e.currentTarget;
    const form = new FormData(formEl);
    const checked = checkPasswordForm(String(form.get("current")), String(form.get("password")), String(form.get("confirm")));
    if ("error" in checked) return setResult({ tone: "error", text: checked.error });
    setState("pending");
    setResult(null);
    try {
      const { sessionsRevoked } = await api<{ sessionsRevoked: number }>("/auth/change-password", { method: "POST", body: checked.body });
      formEl.reset();
      setResult({
        tone: "success",
        text: `Password changed.${sessionsRevoked ? ` ${sessionsRevoked} other sign-in${sessionsRevoked === 1 ? " was" : "s were"} ended, including the desktop app: sign in there again with the new password.` : ""}`,
      });
    } catch (err) {
      setResult({ tone: "error", text: errorMessage(err) });
    } finally {
      setState("idle");
    }
  }

  return (
    <Card title="Change password">
      <form aria-label="Change password" onSubmit={onSubmit} className="flex max-w-md flex-col gap-4">
        {result && <Notice tone={result.tone}>{result.text}</Notice>}
        <Field label="Current password">
          <input name="current" type="password" autoComplete="current-password" required maxLength={PASSWORD_MAX} className={inputClass} />
        </Field>
        <Field label="New password" hint={`${PASSWORD_MIN}–${PASSWORD_MAX} characters. A short sentence works well.`}>
          <input name="password" type="password" autoComplete="new-password" required minLength={PASSWORD_MIN} maxLength={PASSWORD_MAX} className={inputClass} />
        </Field>
        <Field label="Confirm new password">
          <input name="confirm" type="password" autoComplete="new-password" required className={inputClass} />
        </Field>
        <p className="text-xs text-muted">Changing it signs you out everywhere else, including the desktop app. You stay signed in here.</p>
        <div>
          <button type="submit" disabled={state === "pending"} className={buttonClass}>{state === "pending" ? "Saving…" : "Change password"}</button>
        </div>
      </form>
    </Card>
  );
}
