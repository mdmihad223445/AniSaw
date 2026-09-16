import type { SiteSettings } from "../types";
import { MarkdownTerms } from "../shared";

export function Terms({ settings }: { settings: SiteSettings }) {
  return <div className="page-shell legal-page"><MarkdownTerms text={settings.termsText} /></div>;
}
