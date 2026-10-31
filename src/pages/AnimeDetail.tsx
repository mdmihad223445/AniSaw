import { useState } from "react";
import type { Anime, User } from "../types";
import {
  FastImage, TemplateCreditGrid, RecoRail, iconUrls,
  type Page,
} from "../shared";

export function AnimeDetail({ anime, related, go, currentUser, addUserList, saveToCollection, startWatch }: { anime: Anime; related: Anime[]; go: (p: Page, id?: string) => void; currentUser: User | null; addUserList: (k: "watching" | "toWatch" | "watched", id: string) => void; saveToCollection: (animeId: string) => void; startWatch: (episodeId: string) => void }) {
  const [tab, setTab] = useState<"overview" | "staff" | "characters">("overview");
  const firstEpisode = anime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes)[0];
  const totalEpisodes = anime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).length;
  const genreText = (anime.genres?.length ? anime.genres : [anime.genre]).join(", ");
  const staff = anime.staff ?? [];
  const characters = anime.characters ?? [];
  // Live read of the user's saved lists so the buttons reflect real state on every render.
  const isWatching = !!currentUser?.watching.includes(anime.id);
  const isToWatch = !!currentUser?.toWatch.includes(anime.id);
  const isWatched = !!currentUser?.watched.includes(anime.id);
  const detailRows = [
    ["Type", anime.format],
    ["Episodes", String(totalEpisodes || 0)],
    ["Genres", genreText],
    ["Aired", String(anime.seasonYear || anime.year)],
    ["Status", anime.status],
    ["Season", anime.season || "-"],
    ["Studios", anime.studio || "Unknown"],
    ["Rating", String(anime.rating)],
    ["Duration", totalEpisodes ? "Episode length varies" : "-"]
  ];
  return (
    <div className="anime-watch-detail template-detail-page">
      <section className="anime-template-hero">
        <FastImage className="anime-template-bg" src={anime.banner || anime.poster} alt="" eager />
        <div className="anime-template-overlay" />
        <div className="anime-template-hero-content">
          <FastImage className="template-poster" src={anime.poster} alt={anime.title} eager />
          <div className="template-title-block">
            <h1>{anime.title}</h1>
            <div className="template-rating"><span>&#9733;</span><strong>{anime.rating}</strong></div>
            <div className="template-actions template-actions-row">
              <button className="template-watch-left" disabled={!firstEpisode} onClick={() => firstEpisode && startWatch(firstEpisode.id)}>
                <img src={iconUrls.play} alt="" />Watch
              </button>
              <div className="template-status-group">
                <button className={isWatching ? "active" : ""} onClick={() => addUserList("watching", anime.id)}>Watching</button>
                <button className={isToWatch ? "active" : ""} onClick={() => addUserList("toWatch", anime.id)}>To Watch</button>
                <button className={isWatched ? "active" : ""} onClick={() => addUserList("watched", anime.id)}>Watched</button>
              </div>
              <button className="template-collection" onClick={() => saveToCollection(anime.id)}>Add to Collection</button>
            </div>
          </div>
        </div>
      </section>
      <div className="template-poster-spacer" />
      <section className="template-content">
        <div className="detail-tabs template-tabs">{(["overview", "characters", "staff"] as const).map((item) => <button key={item} className={tab === item ? "active" : ""} onClick={() => setTab(item)}>{item === "characters" ? "Characters" : item[0].toUpperCase() + item.slice(1)}</button>)}</div>
        <div className="template-tab-content">
          {tab === "overview" && <div className="template-overview"><aside className="template-details"><h3>Details</h3>{detailRows.map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</aside><section className="template-description"><h3>Description</h3>{(anime.synopsis || "No description has been added yet.").split(/\n\s*\n/).map((paragraph, index) => <p key={index}>{paragraph}</p>)}</section></div>}
          {tab === "characters" && <TemplateCreditGrid title="Characters" items={characters} empty="No characters yet — they sync automatically when the anime is imported." />}
          {tab === "staff" && <TemplateCreditGrid title="Staff" items={staff} empty="No staff yet — they sync automatically when the anime is imported." />}
        </div>
        <RecoRail title="You May Also Like" animes={related} go={go} />
      </section>
    </div>
  );
}
