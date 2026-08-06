import type { NewsArticle } from "../types";
import { EmptyContent, type Page } from "../shared";

export function News({ articles, go }: { articles: NewsArticle[]; go: (p: Page, id?: string) => void }) {
  if (!articles.length) return <EmptyContent title="No news added yet" text="Add news from the admin panel." />;
  // If an article is pinned, it shows full-width at the top (no "Pinned" text badge).
  // If nothing is pinned, show ALL articles in a 3-column grid (3 per row).
  const pinned = articles.find((a) => a.pinned);
  if (pinned) {
    const cards = articles.filter((a) => a !== pinned);
    return <div className="page-shell"><div className="page-title-section"><h1>News</h1></div><button className="news-hero" onClick={() => go("article", pinned.id)}><img src={pinned.image} alt={pinned.title} /><span><small>{pinned.time}</small><strong>{pinned.title}</strong></span></button><div className="news-grid">{cards.map((n) => <button className="news-card" key={n.id} onClick={() => go("article", n.id)}><img src={n.image} alt={n.title} /><span><small>{n.time}</small><strong>{n.title}</strong></span></button>)}</div></div>;
  }
  return <div className="page-shell"><div className="page-title-section"><h1>News</h1></div><div className="news-grid">{articles.map((n) => <button className="news-card" key={n.id} onClick={() => go("article", n.id)}><img src={n.image} alt={n.title} /><span><small>{n.time}</small><strong>{n.title}</strong></span></button>)}</div></div>;
}
