import type { NewsArticle } from "../types";
import { type Page } from "../shared";

export function Article({ article, articles, go }: { article: NewsArticle; articles: NewsArticle[]; go: (p: Page, id?: string) => void }) {
  return <div className="article-page"><small>{article.time}</small><h1>{article.title}</h1><img className="article-hero-img" src={article.image} alt={article.title} />{article.body.map((p) => <p key={p}>{p}</p>)}<h2>You May Also Read</h2><div className="news-grid">{articles.filter((n) => n.id !== article.id).map((n) => <button className="news-card" key={n.id} onClick={() => go("article", n.id)}><img src={n.image} alt={n.title} /><span><small>{n.time}</small><strong>{n.title}</strong></span></button>)}</div></div>;
}
