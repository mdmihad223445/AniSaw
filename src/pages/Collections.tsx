import { useEffect, useState } from "react";
import type { AppData, User } from "../types";
import {
  EmptyContent, CollectionCoverflow, EditCollectionModal, DeleteCollectionModal,
  type Page, type Modal,
} from "../shared";

export function Collections({ data, currentUser, commit, openModal, setMessage, go }: { data: AppData; currentUser: User | null; commit: (d: AppData) => void; openModal: (m: Modal) => void; setMessage: (v: string) => void; go: (p: Page, id?: string) => void }) {
  // Only show collections owned by the current user. Collections without an
  // ownerId (legacy data) are shown to everyone for backwards compat.
  const collections = data.collections.filter((c) => !c.ownerId || c.ownerId === currentUser?.id);
  const [showAll, setShowAll] = useState(false);
  // Per-tile "..." dropdown state — only one dropdown can be open at a time.
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  // Edit modal: when set, shows the edit form pre-filled with this collection.
  const [editingCollection, setEditingCollection] = useState<AppData["collections"][number] | null>(null);
  // Delete confirmation: when set, asks the user to confirm deletion.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Show first 9 by default (3x3 grid like the reference image). Show "Show More" only when there are more than 9.
  const INITIAL_COUNT = 9;
  const visibleCollections = showAll ? collections : collections.slice(0, INITIAL_COUNT);
  const hasMore = collections.length > INITIAL_COUNT;

  // Close any open menu when clicking outside (or pressing Escape).
  useEffect(() => {
    if (!menuOpenId) return;
    const onDoc = () => setMenuOpenId(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpenId(null); };
    window.addEventListener("click", onDoc);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("click", onDoc); window.removeEventListener("keydown", onKey); };
  }, [menuOpenId]);

  const shareCollection = async (collection: AppData["collections"][number]) => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/collection/${collection.id}`);
      setMessage("Collection link copied successfully.");
    } catch {
      setMessage("Copy link failed.");
    }
    setMenuOpenId(null);
  };

  const deleteCollection = async (id: string) => {
    const target = data.collections.find((c) => c.id === id);
    // DATA-INTEGRITY RELEASE: explicit endpoint (owner/admin authorized
    // server-side). The old full-state reconciliation could delete OTHER
    // users' collections when a stale snapshot was committed.
    try {
      const r = await fetch("/api/collection/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ collectionId: id }),
      });
      const j = await r.json() as { ok: boolean; error?: string };
      if (!j.ok) throw new Error(j.error || "Failed to delete collection.");
    } catch (err: any) {
      window.dispatchEvent(new CustomEvent("anisaw:toast", { detail: err?.message || "Failed to delete collection." }));
      return;
    }
    commit({ ...data, collections: data.collections.filter((c) => c.id !== id) });
    setConfirmDeleteId(null);
    setMenuOpenId(null);
    setMessage(`Deleted playlist "${target?.title || "Untitled"}".`);
  };

  return (
    <div className="collections-page">
      <section className="collections-page-inner">
        <div className="collections-page-header">
          <h1>Featured Collections</h1>
          <button className="btn-primary" onClick={() => currentUser ? openModal("collection") : openModal("login")}>+ Create New</button>
        </div>
        {collections.length === 0 ? (
          <EmptyContent title="No collections yet" text="Create your first playlist to organize your favorite anime." centered />
        ) : (
          <>
            <div className="collections-grid-cards">
              {visibleCollections.map((c) => {
                const posters = c.animeIds
                  .map((id) => data.animes.find((a) => a.id === id)?.poster)
                  .filter(Boolean) as string[];
                return (
                  <div key={c.id} className="collection-tile" onClick={() => go("collectionView", c.id)}>
                    <CollectionCoverflow posters={posters} />
                    <div className="collection-tile-meta">
                      <div className="collection-tile-title-row">
                        <strong>{c.title}</strong>
                        <button
                          type="button"
                          className="collection-tile-menu-btn"
                          aria-label="Playlist actions"
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenuOpenId(menuOpenId === c.id ? null : c.id);
                          }}
                        >
                          <span></span><span></span><span></span>
                        </button>
                        {menuOpenId === c.id && (
                          <div className="collection-tile-menu" onClick={(e) => e.stopPropagation()}>
                            <button type="button" onClick={() => { setEditingCollection(c); setMenuOpenId(null); }}>
                              <span className="ctm-icon ctm-edit" aria-hidden="true" />
                              Edit Playlist
                            </button>
                            <button type="button" onClick={() => shareCollection(c)}>
                              <span className="ctm-icon ctm-share" aria-hidden="true" />
                              Share Playlist
                            </button>
                            <button type="button" className="danger-item" onClick={() => { setConfirmDeleteId(c.id); setMenuOpenId(null); }}>
                              <span className="ctm-icon ctm-delete" aria-hidden="true" />
                              Delete Playlist
                            </button>
                          </div>
                        )}
                      </div>
                      <span>{c.animeIds.length} anime</span>
                    </div>
                  </div>
                );
              })}
            </div>
            {hasMore && !showAll && (
              <div className="collections-show-more-wrap">
                <button className="collections-show-more" onClick={() => setShowAll(true)}>Show More</button>
              </div>
            )}
          </>
        )}
      </section>

      {editingCollection && (
        <EditCollectionModal
          collection={editingCollection}
          onSave={(title, description) => {
            commit({
              ...data,
              collections: data.collections.map((c) => c.id === editingCollection.id ? { ...c, title, description } : c)
            });
            setEditingCollection(null);
            setMessage("Playlist updated successfully.");
          }}
          onClose={() => setEditingCollection(null)}
        />
      )}

      {confirmDeleteId && (
        <DeleteCollectionModal
          collection={data.collections.find((c) => c.id === confirmDeleteId)}
          onConfirm={() => deleteCollection(confirmDeleteId)}
          onClose={() => setConfirmDeleteId(null)}
        />
      )}
    </div>
  );
}
