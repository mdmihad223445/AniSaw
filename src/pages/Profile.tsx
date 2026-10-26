import type { Anime, User, UserRole } from "../types";
import { gravatar } from "../storage";
import {
  RoleBadge, AnimeCard, EmptyContent, Gate,
  profileIcons, profileTabLabel,
  type Page,
} from "../shared";

export function Profile({ user, viewer, animes, tab, setTab, go, logout, setMessage }: { user: User | null; viewer: User | null; animes: Anime[]; tab: "watching" | "toWatch" | "watched"; setTab: (t: "watching" | "toWatch" | "watched") => void; go: (p: Page, id?: string) => void; logout: () => void; setMessage: (v: string) => void }) {
  if (!user) return <Gate />;
  const ids = user[tab];
  const ownProfile = viewer?.id === user.id;
  const savedAnime = ids.map((id) => animes.find((a) => a.id === id)).filter(Boolean) as Anime[];

  // NOTE: Premium "Given at" / "End at" / countdown timer are intentionally
  // NOT shown on the user profile. They are admin-only and visible in the
  // Admin panel's user management tab.

  return (
    <div className="profile-page">
      {/* Banner */}
      <div className={`profile-banner profile-banner-${user.bannerSize || "wide"} ${user.bannerUrl ? "" : "empty"}`}>
        {user.bannerUrl ? <img src={user.bannerUrl} alt="" /> : <span>No profile banner</span>}
      </div>

      {/* Overlapping Avatar + Info Section */}
      <div className="profile-info-section">
        <div className="profile-info-left">
          <img className="profile-avatar" src={user.avatarUrl || gravatar(user.email)} alt={user.username} />
          <div className="profile-user-details">
            <h1 className="profile-username">{user.fullName || user.username}</h1>
            <div className="profile-meta-row">
              <span className="profile-at-username">@{user.username}</span>
              <RoleBadge role={(user.role || "free user") as UserRole} verified={false} />
            </div>
          </div>
        </div>
      </div>

      {/* Tab Bar */}
      <div className="profile-tabs-bar">
        {(["watching", "toWatch", "watched"] as const).map((t) => (
          <button key={t} className={`profile-tab-btn${tab === t ? " active" : ""}`} onClick={() => setTab(t)}>
            <img src={profileIcons[t]} alt="" className="profile-tab-icon" />
            <span>{profileTabLabel[t]}</span>
            <span className="profile-tab-count">{user[t].length}</span>
          </button>
        ))}
      </div>

      {/* Grid */}
      <div className="profile-grid-wrap">
        {savedAnime.length ? (
          <div className="anime-grid">{savedAnime.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div>
        ) : (
          <EmptyContent title="Empty library" text="Saved anime will show here." centered />
        )}
        {/* v22: Log Out removed from the library page per user request — it
            lives in the avatar dropdown menu (top-right) and at the bottom of
            the Settings page instead. */}
      </div>
    </div>
  );
}
