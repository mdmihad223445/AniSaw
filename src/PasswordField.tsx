import { useState } from "react";

// =============================================================================
//  Accessible password input with a real show/hide BUTTON (v27.2).
//
//  Contract (regression-tested in tests/v272-admin-users.test.mjs):
//    • Passwords are hidden by default — the input renders type="password".
//    • The toggle is a REAL <button type="button"> — clicking it can never
//      submit a surrounding form.
//    • aria-label + aria-pressed describe the control to screen readers:
//      "Show <label>" / "Hide <label>".
//    • Toggling switches the input to type="text" (and back).
//    • autoComplete is "off" for admin reset fields ("new-password" would
//      offer the ADMIN's own saved password — the wrong account).
// =============================================================================
export function PasswordField({ value, onChange, label, placeholder, autoComplete = "off", id }: {
  value: string; onChange: (v: string) => void; label: string; placeholder?: string; autoComplete?: string; id?: string;
}) {
  const [visible, setVisible] = useState(false);
  const fieldId = id || `pw-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div className="field" style={{ position: "relative" }}>
      <label htmlFor={fieldId}><span>{label}</span></label>
      <div style={{ display: "flex", gap: 6 }}>
        <input
          id={fieldId}
          type={visible ? "text" : "password"}
          value={value}
          placeholder={placeholder}
          autoComplete={autoComplete}
          onChange={(e) => onChange(e.target.value)}
          style={{ flex: 1 }}
        />
        <button
          type="button"
          className="btn-outline"
          aria-label={visible ? `Hide ${label}` : `Show ${label}`}
          aria-pressed={visible}
          title={visible ? `Hide ${label}` : `Show ${label}`}
          onClick={() => setVisible((v) => !v)}
          style={{ padding: "8px 10px", minWidth: 64 }}
        >{visible ? "Hide" : "Show"}</button>
      </div>
    </div>
  );
}
