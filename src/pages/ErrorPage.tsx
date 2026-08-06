import { type Page } from "../shared";

export function ErrorPage({ go }: { go: (p: Page, id?: string) => void }) {
  return <div className="page-shell error-page"><h1>Error 404</h1><p>Page not found.</p><button className="btn-primary" onClick={() => go("home")}>Back to home</button></div>;
}
