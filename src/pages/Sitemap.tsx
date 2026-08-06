import type { AppData } from "../types";
import { type Page } from "../shared";

export function Sitemap({ data, go }: { data: AppData; go: (p: Page, id?: string) => void }) {
  return <div className="page-shell legal-page"><h1>Sitemap</h1><div className="sitemap-grid"><button onClick={() => go("home")}>Home</button><button onClick={() => go("catalog")}>Catalog</button><button onClick={() => go("collections")}>Collections</button><button onClick={() => go("news")}>News</button><button onClick={() => go("terms")}>Terms</button>{data.animes.map((anime) => <button key={anime.id} onClick={() => go("anime", anime.id)}>{anime.title}</button>)}{data.collections.map((collection) => <button key={collection.id} onClick={() => { window.history.pushState(null, "", `/collection/${collection.id}`); window.location.reload(); }}>{collection.title}</button>)}</div></div>;
}
