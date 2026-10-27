import type { Anime, AppData } from "../types";
import { AnimeCard, EmptyContent, type Page } from "../shared";

export function CollectionView({ collection, animes, go, setMessage }: { collection?: AppData["collections"][number]; animes: Anime[]; go: (p: Page, id?: string) => void; setMessage: (v: string) => void }) {
  if (!collection) return <EmptyContent title="Collection not found" text="This playlist link is missing or deleted." />;
  const saved = collection.animeIds.map((id) => animes.find((anime) => anime.id === id)).filter(Boolean) as Anime[];
  const share = async () => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/collection/${collection.id}`);
      setMessage("Collection link copied successfully.");
    } catch {
      setMessage("Copy link failed.");
    }
  };
  return <div className="page-shell collection-view"><div className="page-title-section"><h1>{collection.title}</h1><p className="muted">{collection.description || `${saved.length} anime saved`}</p><button className="btn-outline" onClick={share}>Share collection</button></div><div className="anime-grid">{saved.map((anime) => <AnimeCard key={anime.id} anime={anime} go={go} />)}</div>{!saved.length && <EmptyContent title="No anime in this collection" text="Save anime from the anime detail page first." />}</div>;
}
