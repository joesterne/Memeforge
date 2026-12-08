import {
  useEffect,
  useState,
  useMemo,
  useCallback,
  useDeferredValue,
  useRef,
} from "react";
import { Link, useNavigate } from "react-router";
import {
  Search,
  TrendingUp,
  Upload,
  History,
  Trash2,
  Edit2,
  Image as ImageIcon,
  RefreshCw,
  Filter,
  Sparkles,
  Dices,
  BookMarked,
  Download,
  CheckCircle2,
  Loader2,
  Bot,
  Code2,
  X,
  Copy,
  Check,
  ArrowRight,
  AlertCircle,
} from "lucide-react";
import { useAuth } from "../contexts/AuthContext";
import {
  collection,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  deleteDoc,
  doc,
  setDoc,
} from "firebase/firestore";
import { db } from "../lib/firebase";
import {
  handleFirestoreError,
  OperationType,
} from "../lib/firebaseErrorHandler";
import SearchBar, { type SearchMode } from "../components/SearchBar";
import TemplateCard from "../components/TemplateCard";
import UploadTemplateModal from "../components/UploadTemplateModal";
import { InfiniteScrollLoader } from "../components/InfiniteScrollLoader";
import { localdb } from "../lib/localdb";
import { useLiveQuery } from "dexie-react-hooks";
import { toast } from "sonner";
import { getRecentCreations, deleteRecentCreation, RecentMeme } from "../lib/localStorage";
import { useVotes } from "../contexts/VotesContext";
import { BOOKMARKS } from "../data/bookmarks";
import TrendingTagsBar, {
  TRENDING_TAGS,
  matchesTrendingTag,
} from "../components/TrendingTagsBar";
import {
  isWebMCPSupported,
  registerMemeForgeWebMCPTools,
} from "../lib/webmcp";
import {
  fetchWithRetry,
  saveTemplatesBackup,
  loadTemplatesBackup,
} from "../lib/apiClient";
import { FALLBACK_MEME_TEMPLATES } from "../data/fallbackTemplates";

interface MemeTemplate {
  id: string;
  name: string;
  url: string;
  previewUrl?: string;
  width: number;
  height: number;
  box_count: number;
  dateAdded?: string;
  editorUrl?: string;
  matchScore?: number;
  matchReason?: string;
  is_video?: boolean;
}

interface AgentSuggestedCaption {
  templateHint: string;
  topText: string;
  bottomText: string;
}

interface AgentSearchResponse {
  success: boolean;
  query: string;
  agent: {
    model: string;
    intentSummary: string;
    searchKeywords: string[];
    matchedTemplateNames: string[];
    recommendedTag: string;
    suggestedCaptions: AgentSuggestedCaption[];
  };
  results: {
    templates: MemeTemplate[];
    gifs: MemeTemplate[];
  };
  meta?: {
    totalTemplates: number;
    totalGifs: number;
    type: string;
    cached?: boolean;
  };
}

type SortOption = "trending" | "recent" | "new" | "date_added" | "favorites" | "rating";

// Simple memory cache for memes
let cachedMemes: MemeTemplate[] | null = null;
let cachedTrends: string[] | null = null;

export default function Home() {
  const { user } = useAuth();
  const { votes, handleVote } = useVotes();
  const navigate = useNavigate();
  const [templates, setTemplates] = useState<MemeTemplate[]>(cachedMemes || []);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [searchMode, setSearchMode] = useState<SearchMode>("keyword");
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [agentResult, setAgentResult] = useState<AgentSearchResponse | null>(null);
  const [showAgentApiModal, setShowAgentApiModal] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string>("all");
  const [activeTab, setActiveTab] = useState<"still" | "gif" | "library">("still");
  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState({ current: 0, total: 0 });
  const savedGifs = useLiveQuery(() => localdb.savedGifs.orderBy('importedAt').reverse().toArray());
  const [loading, setLoading] = useState(!cachedMemes);
  const [searchingWeb, setSearchingWeb] = useState(false);
  const [gifs, setGifs] = useState<MemeTemplate[]>([]);
  const [loadingGifs, setLoadingGifs] = useState(false);
  const [gifPage, setGifPage] = useState(1);
  const [nextGifPos, setNextGifPos] = useState<string>("");
  const GIFS_PER_PAGE = 20;

  useEffect(() => {
    if (searchMode === "agent") return;
    let abortController: AbortController | null = null;
    let timeoutId: any;
    if (activeTab === "gif") {
      const fetchGifs = async () => {
        setLoadingGifs(true);
        setGifPage(1);
        setNextGifPos("");
        abortController = new AbortController();
        try {
          const query = deferredSearch.trim() || "trending meme";
          let res = await fetchWithRetry(
            `/api/search-gifs?q=${encodeURIComponent(query)}`,
            { signal: abortController.signal },
            { retries: 1, timeoutMs: 10000 },
          );
          let data = await res.json().catch(() => null);
          if (!res.ok || !data?.success) {
            // Backup: try Google GIF search endpoint directly
            res = await fetchWithRetry(
              `/api/search-google-gifs?q=${encodeURIComponent(query)}`,
              { signal: abortController.signal },
              { retries: 1, timeoutMs: 12000 },
            );
            data = await res.json().catch(() => null);
          }
          if (data?.success) {
            setGifs(data.gifs || []);
            setNextGifPos(data.next || "");
          } else {
            console.error("GIF API Error:", data?.error || "GIF search unavailable");
          }
        } catch (e: any) {
          if (e.name !== "AbortError") {
            console.error("Failed to fetch GIFs:", e);
          }
        } finally {
          setLoadingGifs(false);
        }
      };
      timeoutId = setTimeout(fetchGifs, 500);
    } else if (activeTab === "still" && deferredSearch.trim() !== "") {
      const fetchMemes = async () => {
        setSearchingWeb(true);
        abortController = new AbortController();
        try {
          const res = await fetchWithRetry(
            `/api/search-memes?q=${encodeURIComponent(deferredSearch.trim())}`,
            { signal: abortController.signal },
            { retries: 1, timeoutMs: 12000 },
          );
          const data = await res.json().catch(() => null);
          if (data?.success && Array.isArray(data.memes)) {
            const queryStr = deferredSearch.trim();
            const memesWithQuery = data.memes.map((m: any) => ({ ...m, _query: queryStr }));
            setTemplates((prev) => {
              const newMemes = memesWithQuery.filter(
                (m: any) => !prev.some((p: any) => p.id === m.id),
              );
              return [...newMemes, ...prev]; // put new templates at front
            });
          }
        } catch (e: any) {
          if (e.name !== "AbortError") {
            console.error("Failed to fetch Memes:", e);
          }
        } finally {
          setSearchingWeb(false);
        }
      };
      timeoutId = setTimeout(fetchMemes, 500);
    }

    return () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (abortController) abortController.abort();
    };
  }, [activeTab, deferredSearch, searchMode]);

  const fetchMoreGifs = useCallback(async () => {
    if (!nextGifPos || loadingGifs) return;
    setLoadingGifs(true);
    try {
      const query = deferredSearch.trim() || "trending meme";
      const res = await fetchWithRetry(
        `/api/search-gifs?q=${encodeURIComponent(query)}&pos=${encodeURIComponent(nextGifPos)}`,
        undefined,
        { retries: 1, timeoutMs: 10000 },
      );
      const data = await res.json().catch(() => null);
      if (data?.success) {
        setGifs(prev => {
          const existingIds = new Set(prev.map(g => g.id));
          const newGifs = (data.gifs || []).filter((g: any) => !existingIds.has(g.id));
          return [...prev, ...newGifs];
        });
        setNextGifPos(data.next || "");
        setGifPage(prev => prev + 1);
      }
    } catch (e) {
      console.error("Failed to fetch more GIFs:", e);
    } finally {
      setLoadingGifs(false);
    }
  }, [nextGifPos, loadingGifs, deferredSearch]);
  const importBookmarks = async () => {
    if (isImporting) return;
    setIsImporting(true);
    setImportProgress({ current: 0, total: BOOKMARKS.length });

    let current = 0;
    const BATCH_SIZE = 5;
    for (let i = 0; i < BOOKMARKS.length; i += BATCH_SIZE) {
      const batch = BOOKMARKS.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (bookmark) => {
          try {
            const res = await fetchWithRetry(
              `/api/search-gifs?q=${encodeURIComponent(bookmark)}`,
              undefined,
              { retries: 1, timeoutMs: 8000 },
            );
            const data = await res.json();
            if (data.success && data.gifs && data.gifs.length > 0) {
              const firstGif = data.gifs[0];

              const existing = await localdb.savedGifs
                .where("query")
                .equals(bookmark)
                .first();
              if (!existing) {
                await localdb.savedGifs.add({
                  tenorId: firstGif.id,
                  url: firstGif.url,
                  previewUrl: firstGif.url,
                  title: firstGif.name || bookmark,
                  query: bookmark,
                  importedAt: Date.now(),
                });
              }
            }
          } catch (e) {
            console.error("Failed to import bookmark:", bookmark, e);
          } finally {
            current++;
            setImportProgress({ current, total: BOOKMARKS.length });
          }
        }),
      );
    }
    
    setIsImporting(false);
    toast.success("Import completed!");
  };

  const clearLibrary = async () => {
    await localdb.savedGifs.clear();
    toast.success("Library cleared");
  };

  const [webResultFetched, setWebResultFetched] = useState(false);
  const [sortBy, setSortBy] = useState<SortOption>("trending");
  const [gifSortBy, setGifSortBy] = useState<SortOption>("trending");
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const [generatingAI, setGeneratingAI] = useState(false);

  const [userMemes, setUserMemes] = useState<any[]>([]);
  const [memesLoading, setMemesLoading] = useState(false);
  const [recentCreations, setRecentCreations] = useState<RecentMeme[]>([]);

  const [favorites, setFavorites] = useState<Record<string, any>>({});
  const [favoritesLoading, setFavoritesLoading] = useState(false);
  const [showUploadModal, setShowUploadModal] = useState(false);

  useEffect(() => {
    setRecentCreations(getRecentCreations());
    const saved = localStorage.getItem("recent_templates");
    if (saved) {
      try {
        setRecentIds(JSON.parse(saved));
      } catch (e) {}
    }
  }, []);

  const markRecent = useCallback((id: string) => {
    setRecentIds((prev) => {
      const next = [id, ...prev.filter((x) => x !== id)].slice(0, 50);
      localStorage.setItem("recent_templates", JSON.stringify(next));
      return next;
    });
  }, []);

  const fetchTrending = useCallback(async (force = false) => {
    if (cachedMemes && !force) {
      setTemplates(cachedMemes);
      setLoading(false);
      return;
    }

    setLoading(true);

    // Run Trends, Imgflip catalog, and Firestore custom templates in parallel
    const trendsPromise: Promise<string[]> = (!cachedTrends || force)
      ? fetchWithRetry(
          `/api/trending-searches${force ? "?force=true" : ""}`,
          undefined,
          { retries: 1, timeoutMs: 8000 },
        )
          .then(async (res) => {
            if (!res.ok) return cachedTrends || [];
            const trendsData = await res.json();
            if (trendsData.success && Array.isArray(trendsData.terms)) {
              cachedTrends = trendsData.terms;
              return trendsData.terms as string[];
            }
            return cachedTrends || [];
          })
          .catch((e) => {
            console.error("Failed to fetch Google Trends", e);
            return cachedTrends || [];
          })
      : Promise.resolve(cachedTrends);

    const imgflipPromise: Promise<{ memes: MemeTemplate[]; usedBackup: boolean }> = (async () => {
      try {
        const res = await fetchWithRetry(
          "https://api.imgflip.com/get_memes",
          undefined,
          { retries: 1, timeoutMs: 8000 },
        );
        if (!res.ok) throw new Error(`Imgflip API failed (${res.status})`);
        const data = await res.json();
        if (data.success && Array.isArray(data.data?.memes) && data.data.memes.length > 0) {
          const baseTime = Date.now();
          const parsed = data.data.memes.map((m: any, idx: number) => ({
            ...m,
            dateAdded: new Date(baseTime - idx * 3600000).toISOString(),
          }));
          saveTemplatesBackup(parsed);
          return { memes: parsed, usedBackup: false };
        }
        throw new Error("Invalid response from Imgflip");
      } catch (primaryErr) {
        console.warn("Primary Imgflip fetch failed, trying server backup:", primaryErr);
        try {
          const backupRes = await fetchWithRetry(
            "/api/templates?limit=100",
            undefined,
            { retries: 1, timeoutMs: 8000 },
          );
          if (backupRes.ok) {
            const backupData = await backupRes.json();
            if (backupData.success && Array.isArray(backupData.templates) && backupData.templates.length > 0) {
              return { memes: backupData.templates as MemeTemplate[], usedBackup: true };
            }
          }
        } catch (serverBackupErr) {
          console.warn("Server /api/templates backup failed:", serverBackupErr);
        }

        const localBackup = loadTemplatesBackup<MemeTemplate>();
        if (localBackup && localBackup.length > 0) {
          return { memes: localBackup, usedBackup: true };
        }

        return {
          memes: FALLBACK_MEME_TEMPLATES.map((t) => ({ ...t })),
          usedBackup: true,
        };
      }
    })();

    const firestorePromise: Promise<MemeTemplate[]> =
      db && db.app.options.projectId !== "MOCK"
        ? getDocs(query(collection(db, "templates"), orderBy("createdAt", "desc"), limit(50)))
            .then((snaps) =>
              snaps.docs.map((d) => ({
                id: d.id,
                ...d.data(),
                dateAdded: d.data().createdAt || new Date().toISOString(),
              })) as MemeTemplate[]
            )
            .catch((err) => {
              handleFirestoreError(err, OperationType.LIST, "templates");
              return [];
            })
        : Promise.resolve([]);

    try {
      const [trendsList, { memes: baseMemes, usedBackup }, customTemplates] =
        await Promise.all([trendsPromise, imgflipPromise, firestorePromise]);

      let memes = [...baseMemes];
      if (trendsList.length > 0) {
        const lowerTerms = trendsList.map((t) => t.toLowerCase());
        const scoreMap = new Map<string, number>();
        for (const m of memes) {
          const lowerName = m.name.toLowerCase();
          let matchCount = 0;
          for (const term of lowerTerms) {
            if (lowerName.includes(term)) matchCount++;
          }
          scoreMap.set(m.id, matchCount + (force ? Math.random() * 0.5 : 0));
        }
        memes.sort((a, b) => (scoreMap.get(b.id) ?? 0) - (scoreMap.get(a.id) ?? 0));
      } else if (force) {
        memes.sort(() => Math.random() - 0.5);
      }

      if (customTemplates.length > 0) {
        memes = [...customTemplates, ...memes];
      }

      cachedMemes = memes;
      setTemplates(memes);
      if (usedBackup) {
        toast.info("Using backup meme catalog while Imgflip is unavailable.");
      }
    } catch (err) {
      console.error("Memes fetch error:", err);
      const fallback = FALLBACK_MEME_TEMPLATES.map((t) => ({ ...t }));
      setTemplates(fallback);
      toast.info("Loaded built-in meme catalog.");
    } finally {
      setLoading(false);
    }
  }, []);

  const searchWeb = async () => {
    if (!search) return;
    setSearchingWeb(true);
    setWebResultFetched(false);
    try {
      const endpoint =
        activeTab === "gif"
          ? `/api/search-google-gifs?q=${encodeURIComponent(search)}`
          : `/api/search-memes?q=${encodeURIComponent(search)}`;

      let res = await fetchWithRetry(endpoint, undefined, { retries: 1, timeoutMs: 15000 });
      let data = await res.json().catch(() => null);

      if ((!res.ok || !data?.success) && activeTab === "gif") {
        res = await fetchWithRetry(
          `/api/search-gifs?q=${encodeURIComponent(search)}`,
          undefined,
          { retries: 1, timeoutMs: 12000 },
        );
        data = await res.json().catch(() => null);
      }

      if (!res.ok) throw new Error(data?.error || "Web search request failed");

      if (activeTab === "gif") {
        if (data.success && Array.isArray(data.gifs)) {
          if (data.gifs.length === 0) {
            toast.info("No Google GIF results found for this search.");
          } else {
            setGifs((prev) => {
              const newGifs = data.gifs.filter(
                (m: any) => !prev.some((p: any) => p.id === m.id),
              );
              return [...newGifs, ...prev]; // put new templates at front
            });
            toast.success(`Found ${data.gifs.length} GIFs from Google.`);
          }
        } else {
          throw new Error(data.error || "Web search returned error");
        }
      } else {
        if (data.success && Array.isArray(data.memes)) {
          if (data.memes.length === 0) {
            toast.info("No more web templates found for this search.");
          } else {
            const queryStr = search.trim();
            const memesWithQuery = data.memes.map((m: any) => ({ ...m, _query: queryStr }));
            setTemplates((prev) => {
              const newTemps = memesWithQuery.filter(
                (m: any) => !prev.some((p: any) => p.id === m.id),
              );
              return [...newTemps, ...prev]; // put new templates at front
            });
            toast.success(`Found ${data.memes.length} templates from the web.`);
          }
        } else {
          throw new Error(data.error || "Web search returned error");
        }
      }
    } catch (e: any) {
      console.error("Web search failed", e);
      if (e.name === "AbortError") {
        toast.error("Web search timed out. Please try again.");
      } else {
        toast.error("Web search failed.");
      }
    } finally {
      setSearchingWeb(false);
      setWebResultFetched(true);
    }
  };

  const generateMemeAI = async () => {
    if (!search) return;
    setGeneratingAI(true);
    try {
      const res = await fetchWithRetry(
        "/api/generate-meme",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: search }),
        },
        { retries: 1, timeoutMs: 25000 },
      );

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || "AI Generator request failed");
      }

      if (data?.success && data.imageUrl) {
        const aiMeme = {
          id: `ai_${Date.now()}`,
          name: `AI: ${search}`,
          url: data.imageUrl,
          width: 800,
          height: 800,
          box_count: 2,
          dateAdded: new Date().toISOString(),
        };
        setTemplates((prev) => [aiMeme, ...prev]);
        setRecentIds((prev) => [aiMeme.id, ...prev]);
      } else {
        toast.error(
          data?.error?.includes("API key")
            ? "Gemini API key is required. Please add it to your settings."
            : data?.error || "Could not generate image.",
        );
      }
    } catch (e: any) {
      console.error("AI Gen request failed", e);
      if (e.name === "AbortError") {
        toast.error("AI Generation timed out. Please try again.");
      } else {
        toast.error(
          e?.message || "Failed to generate image. Ensure API connections are active.",
        );
      }
    } finally {
      setGeneratingAI(false);
    }
  };

  useEffect(() => {
    fetchTrending();
  }, [fetchTrending]);

  useEffect(() => {
    if (!user) {
      setUserMemes([]);
      setFavorites({});
      return;
    }

    const fetchUserData = async () => {
      if (!db || db.app.options.projectId === "MOCK") {
        setMemesLoading(false);
        setFavoritesLoading(false);
        return;
      }
      setMemesLoading(true);
      setFavoritesLoading(true);
      try {
        const qMemes = query(
          collection(db, "memes"),
          where("authorId", "==", user.uid),
        );
        const snapsMemes = await getDocs(qMemes);
        const dataMemes = snapsMemes.docs.map((d) => ({
          id: d.id,
          ...d.data(),
        }));
        dataMemes.sort(
          (a: any, b: any) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        );
        setUserMemes(dataMemes);

        const qFavs = query(
          collection(db, "favorites"),
          where("userId", "==", user.uid),
        );
        const snapsFavs = await getDocs(qFavs);
        const favsMap: Record<string, any> = {};
        snapsFavs.docs.forEach((d) => {
          favsMap[d.data().templateId] = { id: d.id, ...d.data() };
        });
        setFavorites(favsMap);
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, "userdata");
      } finally {
        setMemesLoading(false);
        setFavoritesLoading(false);
      }
    };
    fetchUserData();
  }, [user]);

  const handleDeleteMeme = useCallback(
    async (e: React.MouseEvent, id: string) => {
      e.preventDefault();
      if (!confirm("Are you sure you want to delete this template/meme?"))
        return;
      try {
        await deleteDoc(doc(db, "memes", id));
        setUserMemes((prev) => prev.filter((m) => m.id !== id));
        toast.success("Meme deleted successfully.");
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `memes/${id}`);
      }
    },
    [],
  );

  const handleRemoveRecentLocal = useCallback((e: React.MouseEvent, id: string) => {
    e.preventDefault();
    deleteRecentCreation(id);
    setRecentCreations((prev) => prev.filter((m) => m.id !== id));
    toast.success("Removed from local history");
  }, []);

  const toggleFavorite = useCallback(
    async (
      e: React.MouseEvent,
      template: MemeTemplate,
      isFavorited: boolean,
    ) => {
      e.preventDefault();
      e.stopPropagation();
      if (!user) {
        toast.error("You must be logged in to favorite templates.");
        return;
      }

      const docId = `${user.uid}_${template.id}`;

      try {
        if (isFavorited) {
          await deleteDoc(doc(db, "favorites", docId));
          setFavorites((prev) => {
            const next = { ...prev };
            delete next[template.id];
            return next;
          });
          toast.success("Removed from favorites");
        } else {
          const newFav = {
            userId: user.uid,
            templateId: template.id,
            url: template.url,
            name: template.name,
            createdAt: new Date().toISOString(),
          };
          await setDoc(doc(db, "favorites", docId), newFav);
          setFavorites((prev) => ({
            ...prev,
            [template.id]: { id: docId, ...newFav },
          }));
          toast.success("Added to favorites");
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `favorites/${docId}`);
      }
    },
    [user],
  );

  const tagCounts = useMemo(() => {
    const counts: Record<string, number> = { all: templates.length };
    for (const tag of TRENDING_TAGS) {
      if (tag.id === "all") continue;
      counts[tag.id] = templates.filter((t) => matchesTrendingTag(t.name, tag.id)).length;
    }
    return counts;
  }, [templates]);

  const handleSelectTag = useCallback((tagId: string) => {
    setSelectedTag(tagId);
    if (activeTab === "gif" && tagId !== "all") {
      const tag = TRENDING_TAGS.find((t) => t.id === tagId);
      if (tag) {
        setSearch(tag.gifQuery);
      }
    } else if (activeTab === "gif" && tagId === "all") {
      setSearch("");
    }
  }, [activeTab]);

  const handleClearFilters = useCallback(() => {
    setSelectedTag("all");
    setSearch("");
    setAgentResult(null);
    setAgentError(null);
  }, []);

  const runAgentSearch = useCallback(
    async (overrideQuery?: string, overrideType?: "all" | "still" | "gif") => {
      const targetQuery = (overrideQuery ?? search).trim();
      if (!targetQuery) {
        toast.info("Enter a description or mood for the AI Search Agent.");
        return null;
      }

      if (overrideQuery !== undefined) {
        setSearch(overrideQuery);
      }
      setSearchMode("agent");
      setAgentLoading(true);
      setAgentError(null);

      try {
        const searchType =
          overrideType ?? (activeTab === "gif" ? "gif" : "all");
        const res = await fetchWithRetry(
          "/api/agent/search",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: targetQuery,
              type: searchType,
              limit: 20,
            }),
          },
          { retries: 1, timeoutMs: 22000 },
        );
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "AI agent search failed.");
        }

        const typed = data as AgentSearchResponse;
        setAgentResult(typed);
        setSelectedTag("all");

        const returnedTemplates = typed.results?.templates || [];
        if (returnedTemplates.length > 0) {
          setTemplates((prev) => {
            const incomingIds = new Set(
              returnedTemplates.map((m) => String(m.id)),
            );
            const remaining = prev.filter((p) => !incomingIds.has(String(p.id)));
            return [...returnedTemplates, ...remaining];
          });
        }

        const returnedGifs = typed.results?.gifs || [];
        if (returnedGifs.length > 0) {
          setGifs((prev) => {
            const incomingIds = new Set(returnedGifs.map((g) => String(g.id)));
            const remaining = prev.filter((p) => !incomingIds.has(String(p.id)));
            return [...returnedGifs, ...remaining];
          });
        }

        return typed;
      } catch (err: any) {
        const msg = err?.message || "Failed to run AI agent search.";
        setAgentError(msg);
        toast.error(msg);
        return null;
      } finally {
        setAgentLoading(false);
      }
    },
    [search, activeTab],
  );

  const openSuggestedCaptionInEditor = useCallback(
    (caption: AgentSuggestedCaption) => {
      const hintLower = (caption.templateHint || "").toLowerCase();
      const pool = [
        ...(agentResult?.results?.templates || []),
        ...templates,
      ];

      let matched =
        pool.find((t) => t.name.toLowerCase() === hintLower) ||
        pool.find(
          (t) =>
            hintLower &&
            (t.name.toLowerCase().includes(hintLower) ||
              hintLower.includes(t.name.toLowerCase())),
        ) ||
        agentResult?.results?.templates?.[0] ||
        templates[0];

      if (!matched) {
        toast.error("No matching template loaded yet.");
        return;
      }

      const initialTexts: Array<{ text: string; position: "top" | "bottom" }> = [];
      if (caption.topText?.trim()) {
        initialTexts.push({ text: caption.topText.trim(), position: "top" });
      }
      if (caption.bottomText?.trim()) {
        initialTexts.push({ text: caption.bottomText.trim(), position: "bottom" });
      }

      markRecent(matched.id);
      navigate(`/editor/template_${matched.id}`, {
        state: {
          template: matched,
          initialTexts,
        },
      });
    },
    [agentResult, templates, markRecent, navigate],
  );

  const agentMatchedScoreMap = useMemo(() => {
    const map = new Map<string, number>();
    if (agentResult?.results?.templates) {
      agentResult.results.templates.forEach((t, idx) => {
        map.set(String(t.id), t.matchScore ?? Math.max(100 - idx, 1));
      });
    }
    return map;
  }, [agentResult]);

  const recentIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    recentIds.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [recentIds]);

  const templateRatingVotes = sortBy === "rating" ? votes : null;
  const gifRatingVotes = gifSortBy === "rating" ? votes : null;

  const sortedAndFilteredTemplates = useMemo(() => {
    const trimmedSearch = deferredSearch.trim();
    const lowerSearch = trimmedSearch.toLowerCase();
    const agentActiveForQuery = Boolean(
      agentResult &&
        trimmedSearch &&
        agentResult.query.toLowerCase() === lowerSearch,
    );

    let result = templates.filter((t) => {
      const matchesAgent =
        agentActiveForQuery && agentMatchedScoreMap.has(String(t.id));
      const matchesSearch =
        !trimmedSearch ||
        matchesAgent ||
        t.name.toLowerCase().includes(lowerSearch) ||
        (t as any)._query === trimmedSearch;
      const matchesTag =
        selectedTag === "all" || matchesTrendingTag(t.name, selectedTag);
      return matchesSearch && matchesTag;
    });

    if (agentActiveForQuery && sortBy === "trending") {
      result.sort((a, b) => {
        const scoreA = agentMatchedScoreMap.get(String(a.id)) ?? 0;
        const scoreB = agentMatchedScoreMap.get(String(b.id)) ?? 0;
        return scoreB - scoreA;
      });
      return result;
    }

    // Inject favorites that might not be in the current templates pool
    if (sortBy === "favorites") {
      const favoriteTemplates = Object.values(favorites).map((f) => ({
        id: f.templateId,
        name: f.name,
        url: f.url,
        width: 800,
        height: 800,
        box_count: 2,
      }));

      result = favoriteTemplates.filter((t) => {
        const matchesSearch =
          !trimmedSearch ||
          t.name.toLowerCase().includes(lowerSearch);
        const matchesTag = selectedTag === "all" || matchesTrendingTag(t.name, selectedTag);
        return matchesSearch && matchesTag;
      });
    } else {
      switch (sortBy) {
        case "recent":
          result.sort((a, b) => {
            const idxA = recentIndexMap.get(a.id);
            const idxB = recentIndexMap.get(b.id);
            if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
            if (idxA !== undefined) return -1;
            if (idxB !== undefined) return 1;
            return 0;
          });
          break;
        case "new":
          result.sort((a, b) => parseInt(b.id) - parseInt(a.id));
          break;
        case "date_added":
          result.sort((a, b) =>
            (b.dateAdded || "").localeCompare(a.dateAdded || ""),
          );
          break;
        case "rating":
          if (templateRatingVotes) {
            result.sort((a, b) => {
              const scoreA = ((templateRatingVotes[a.id]?.upvoters?.length || 0) - (templateRatingVotes[a.id]?.downvoters?.length || 0));
              const scoreB = ((templateRatingVotes[b.id]?.upvoters?.length || 0) - (templateRatingVotes[b.id]?.downvoters?.length || 0));
              return scoreB - scoreA;
            });
          }
          break;
        case "trending":
        default:
          break;
      }
    }
    return result;
  }, [
    templates,
    deferredSearch,
    selectedTag,
    sortBy,
    recentIndexMap,
    favorites,
    templateRatingVotes,
    agentResult,
    agentMatchedScoreMap,
  ]);

  const sortedAndFilteredGifs = useMemo(() => {
    let result = [...gifs];

    if (selectedTag !== "all") {
      result = result.filter((g) => matchesTrendingTag(g.name || "", selectedTag));
    }

    if (gifSortBy === "favorites") {
      const lowerSearch = deferredSearch.toLowerCase();
      const favoriteTemplates = Object.values(favorites)
        .filter((f) => f.templateId.startsWith("gif_"))
        .map((f) => ({
          id: f.templateId,
          name: f.name,
          url: f.url,
          width: 800,
          height: 800,
          box_count: 1,
          is_video: true,
        }));

      result = favoriteTemplates.filter((t) =>
        t.name.toLowerCase().includes(lowerSearch),
      );
    } else {
      switch (gifSortBy) {
        case "recent":
          result.sort((a, b) => {
            const idxA = recentIndexMap.get(a.id);
            const idxB = recentIndexMap.get(b.id);
            if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
            if (idxA !== undefined) return -1;
            if (idxB !== undefined) return 1;
            return 0;
          });
          break;
        case "new":
          result.sort((a, b) => {
            const valA = parseInt(a.id.replace("gif_", ""));
            const valB = parseInt(b.id.replace("gif_", ""));
            if (!isNaN(valA) && !isNaN(valB)) return valB - valA;
            return 0;
          });
          break;
        case "date_added":
          result.sort((a, b) =>
            (b.dateAdded || "").localeCompare(a.dateAdded || ""),
          );
          break;
        case "rating":
          if (gifRatingVotes) {
            result.sort((a, b) => {
              const scoreA = ((gifRatingVotes[a.id]?.upvoters?.length || 0) - (gifRatingVotes[a.id]?.downvoters?.length || 0));
              const scoreB = ((gifRatingVotes[b.id]?.upvoters?.length || 0) - (gifRatingVotes[b.id]?.downvoters?.length || 0));
              return scoreB - scoreA;
            });
          }
          break;
        case "trending":
        default:
          break;
      }
    }
    return result;
  }, [gifs, deferredSearch, selectedTag, gifSortBy, recentIndexMap, favorites, gifRatingVotes]);

  const feelLucky = useCallback(() => {
    const list = activeTab === "gif" ? gifs : templates;
    if (list.length > 0) {
      const randomIndex = Math.floor(Math.random() * list.length);
      const randomTemplate = list[randomIndex];
      navigate(`/editor/template_${randomTemplate.id}`, {
        state: { template: randomTemplate },
      });
    }
  }, [templates, gifs, activeTab, navigate]);

  const latestStateRef = useRef({
    templates,
    gifs,
    activeTab,
    runAgentSearch,
    handleSelectTag,
    navigate,
    markRecent,
  });

  useEffect(() => {
    latestStateRef.current = {
      templates,
      gifs,
      activeTab,
      runAgentSearch,
      handleSelectTag,
      navigate,
      markRecent,
    };
  });

  // Expose browser-side WebMCP tools so AI browser agents can interact directly
  useEffect(() => {
    return registerMemeForgeWebMCPTools([
      {
        name: "search_memes",
        description:
          "Filter MemeForge meme templates or GIFs using keyword search and optionally switch media tab.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search keywords" },
            tab: {
              type: "string",
              enum: ["still", "gif"],
              description: "Target media tab",
            },
          },
          required: ["query"],
        },
        execute: async ({ query: q, tab }) => {
          const text = String(q || "").trim();
          setSearchMode("keyword");
          setAgentResult(null);
          if (tab === "gif" || tab === "still") {
            setActiveTab(tab);
          }
          setSearch(text);
          const pool =
            tab === "gif"
              ? latestStateRef.current.gifs
              : latestStateRef.current.templates;
          const matches = pool
            .filter((m) => m.name.toLowerCase().includes(text.toLowerCase()))
            .slice(0, 10)
            .map((m) => ({
              id: m.id,
              name: m.name,
              url: m.url,
              editorUrl: `/editor/template_${m.id}`,
            }));
          return { query: text, count: matches.length, matches };
        },
      },
      {
        name: "search_with_ai_agent",
        description:
          "Run semantic natural-language meme search with the MemeForge AI Search Agent, returning intent analysis, ranked templates, GIFs, and caption suggestions.",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Natural-language mood, scenario, or topic",
            },
            type: { type: "string", enum: ["all", "still", "gif"] },
          },
          required: ["query"],
        },
        execute: async ({ query: q, type }) => {
          const res = await latestStateRef.current.runAgentSearch(
            String(q || ""),
            type === "still" || type === "gif" ? type : "all",
          );
          return res || { success: false, error: "Agent search failed." };
        },
      },
      {
        name: "filter_trending_tag",
        description:
          "Filter MemeForge templates by trending category tag ID (e.g. viral, reactions, animals, gaming, work, relatable, movies, anime, classics, crypto, chill, all).",
        inputSchema: {
          type: "object",
          properties: {
            tagId: { type: "string" },
          },
          required: ["tagId"],
        },
        execute: ({ tagId }) => {
          const valid = TRENDING_TAGS.find((t) => t.id === tagId);
          if (!valid) {
            return {
              success: false,
              error: `Unknown tag '${tagId}'. Valid tags: ${TRENDING_TAGS.map((t) => t.id).join(", ")}`,
            };
          }
          latestStateRef.current.handleSelectTag(valid.id);
          return { success: true, selectedTag: valid.id, label: valid.label };
        },
      },
      {
        name: "open_meme_editor",
        description:
          "Open a specific meme template in the MemeForge editor, optionally pre-filling top and bottom captions.",
        inputSchema: {
          type: "object",
          properties: {
            templateId: { type: "string", description: "Template ID" },
            topText: { type: "string", description: "Optional top text" },
            bottomText: { type: "string", description: "Optional bottom text" },
          },
          required: ["templateId"],
        },
        execute: ({ templateId, topText, bottomText }) => {
          const found = latestStateRef.current.templates.find(
            (t) => String(t.id) === String(templateId),
          );
          if (!found) {
            return { success: false, error: `Template '${templateId}' not found.` };
          }
          const initialTexts: Array<{ text: string; position: "top" | "bottom" }> = [];
          if (topText) initialTexts.push({ text: String(topText), position: "top" });
          if (bottomText) initialTexts.push({ text: String(bottomText), position: "bottom" });
          latestStateRef.current.markRecent(found.id);
          latestStateRef.current.navigate(`/editor/template_${found.id}`, {
            state: { template: found, initialTexts },
          });
          return {
            success: true,
            navigatedTo: `/editor/template_${found.id}`,
            templateName: found.name,
          };
        },
      },
    ]);
  }, []);

  const copyAgentText = useCallback(async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedEndpoint(label);
      setTimeout(() => setCopiedEndpoint(null), 2000);
      toast.success(`${label} copied`);
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  }, []);

  return (
    <div className="space-y-6 animate-in fade-in duration-500">
      <div className="text-center space-y-4 max-w-3xl mx-auto py-8">
        <h1 className="text-4xl sm:text-5xl font-black tracking-tighter text-zinc-900 dark:text-white">
          Create Epic Memes <span className="text-indigo-600 dark:text-indigo-400">Together</span>
        </h1>
        <p className="text-lg text-zinc-600 dark:text-zinc-400">
          Start from a trending template, ask the AI Search Agent by mood or
          scenario, or connect an external AI agent.
        </p>

        <div className="flex flex-col sm:flex-row items-center justify-center gap-3 max-w-3xl mx-auto mt-6 px-4">
          <SearchBar
            value={search}
            onChange={(val) => {
              setSearch(val);
              if (!val.trim()) {
                setAgentResult(null);
                setAgentError(null);
              }
            }}
            mode={searchMode}
            onModeChange={(nextMode) => {
              setSearchMode(nextMode);
              setAgentError(null);
              if (nextMode === "keyword") {
                setAgentResult(null);
              }
            }}
            onSubmit={() => {
              if (searchMode === "agent") {
                void runAgentSearch();
              }
            }}
            loading={agentLoading}
            placeholder="Search templates..."
            className="w-full sm:flex-1"
          />
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={feelLucky}
              className="flex items-center gap-2 px-5 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-white rounded-full font-bold transition-all shadow-sm whitespace-nowrap shrink-0 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              <Dices
                className="w-4 h-4 text-indigo-400 animate-spin"
                style={{ animationDuration: "4s" }}
              />
              I'm Feeling Lucky
            </button>
            <button
              type="button"
              onClick={() => setShowAgentApiModal(true)}
              className="flex items-center gap-1.5 px-3.5 py-2.5 bg-zinc-900 hover:bg-zinc-800 border border-white/10 text-zinc-200 rounded-full font-semibold transition-colors whitespace-nowrap shrink-0 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              title="Inspect AI Agent API & WebMCP tools"
            >
              <Code2 className="w-4 h-4 text-indigo-400" />
              Agent API
            </button>
          </div>
        </div>
      </div>

      {/* Trending Tags Bar */}
      <div className="w-full max-w-7xl mx-auto px-2">
        <TrendingTagsBar
          selectedTag={selectedTag}
          onSelectTag={handleSelectTag}
          tagCounts={tagCounts}
          activeTab={activeTab}
          totalMatchingTemplates={
            activeTab === "still"
              ? sortedAndFilteredTemplates.length
              : sortedAndFilteredGifs.length
          }
          onClearFilters={handleClearFilters}
          searchQuery={search}
        />
      </div>

      {/* AI Search Agent Error / Results Panel */}
      {agentError && (
        <div className="w-full max-w-7xl mx-auto px-2">
          <div className="bg-red-950/50 border border-red-500/30 rounded-2xl p-4 flex items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-bold text-red-200">AI Search Agent Error</p>
                <p className="text-xs text-red-300/90 mt-0.5">{agentError}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAgentError(null)}
              className="p-1.5 text-red-300 hover:text-white rounded-lg transition-colors"
              aria-label="Dismiss error"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {agentResult && (
        <div className="w-full max-w-7xl mx-auto px-2">
          <div className="bg-zinc-900 border border-indigo-500/30 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/10 pb-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-indigo-400">
                  <Bot className="w-4 h-4" />
                  <span>AI Search Agent</span>
                  <span className="text-zinc-500">·</span>
                  <span className="text-zinc-400 font-medium normal-case">
                    {agentResult.results.templates.length} templates ·{" "}
                    {agentResult.results.gifs.length} GIFs
                  </span>
                </div>
                <p className="text-sm font-medium text-zinc-100">
                  {agentResult.agent.intentSummary}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {agentResult.agent.recommendedTag &&
                  agentResult.agent.recommendedTag !== "all" && (
                    <button
                      type="button"
                      onClick={() =>
                        handleSelectTag(agentResult.agent.recommendedTag)
                      }
                      className="px-3 py-1.5 bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/30 text-indigo-300 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                    >
                      Tag:{" "}
                      {TRENDING_TAGS.find(
                        (t) => t.id === agentResult.agent.recommendedTag,
                      )?.label || agentResult.agent.recommendedTag}
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() => {
                    setAgentResult(null);
                    setSearchMode("keyword");
                  }}
                  className="flex items-center gap-1 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                  Clear Agent
                </button>
              </div>
            </div>

            {agentResult.agent.searchKeywords?.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-zinc-400 mr-1">
                  Related keywords:
                </span>
                {agentResult.agent.searchKeywords.map((kw) => (
                  <button
                    key={kw}
                    type="button"
                    onClick={() => {
                      setSearchMode("keyword");
                      setAgentResult(null);
                      setSearch(kw);
                    }}
                    className="px-2.5 py-1 bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-zinc-200 rounded-md text-xs font-medium transition-colors whitespace-nowrap"
                  >
                    {kw}
                  </button>
                ))}
              </div>
            )}

            {agentResult.agent.suggestedCaptions?.length > 0 && (
              <div className="space-y-2.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                  Suggested Captions — Ready to Edit
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {agentResult.agent.suggestedCaptions.map((cap, idx) => (
                    <div
                      key={idx}
                      className="bg-zinc-950/70 border border-white/10 rounded-xl p-3.5 flex flex-col justify-between gap-3"
                    >
                      <div className="space-y-1.5">
                        <p className="text-xs font-bold text-indigo-400 truncate">
                          {cap.templateHint}
                        </p>
                        {cap.topText && (
                          <p className="text-xs text-zinc-200 font-medium">
                            <span className="text-zinc-500">Top:</span> {cap.topText}
                          </p>
                        )}
                        {cap.bottomText && (
                          <p className="text-xs text-zinc-200 font-medium">
                            <span className="text-zinc-500">Bottom:</span> {cap.bottomText}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => openSuggestedCaptionInEditor(cap)}
                        className="flex items-center justify-center gap-1.5 w-full py-2 px-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-bold transition-colors whitespace-nowrap"
                      >
                        <span>Open in Editor</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {recentCreations.length > 0 && (
        <div className="mb-8">
          <div className="flex items-center justify-between pt-4 mb-4">
            <h2 className="text-xl font-bold flex items-center gap-2 text-zinc-100 tracking-tight">
              <History className="text-indigo-400 w-5 h-5" /> Recent Memes
            </h2>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
            {recentCreations.map((meme) => (
              <div
                key={meme.id}
                className="group relative rounded-3xl overflow-hidden shadow-lg hover:shadow-2xl transition-all duration-300 bg-zinc-900 border border-white/10 flex flex-col hover:border-indigo-500/50"
              >
                <Link
                  to={`/editor/${meme.id}`}
                  className="block aspect-square relative bg-zinc-950"
                >
                  {meme.thumbnailUrl ? (
                    <img
                      src={meme.thumbnailUrl}
                      loading="lazy"
                      alt={meme.title}
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-zinc-700 bg-zinc-900 font-medium text-xs">
                      Blank Canvas
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent p-3 pt-6 pointer-events-none">
                    <p className="font-bold text-sm text-white truncate drop-shadow-md">
                      {meme.title || "Custom Meme"}
                    </p>
                  </div>
                </Link>
                <div className="absolute top-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                  <button
                    onClick={(e) => handleRemoveRecentLocal(e, meme.id)}
                    className="p-2 bg-red-600/90 hover:bg-red-500 text-white rounded-full shadow-lg backdrop-blur-sm transition-colors text-xs flex items-center justify-center"
                    title="Remove from history"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {user && (
        <>
          <div className="flex items-center justify-between pt-4">
            <h2 className="text-xl font-bold flex items-center gap-2 text-zinc-100 tracking-tight">
              <History className="text-indigo-400 w-5 h-5" /> Your Templates
            </h2>
          </div>

          {memesLoading ? (
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4">
              {[...Array(6)].map((_, i) => (
                <div
                  key={i}
                  className="aspect-square bg-zinc-900 rounded-3xl animate-pulse border border-white/5"
                ></div>
              ))}
            </div>
          ) : userMemes.length === 0 ? (
            <div className="bg-zinc-900 border border-white/10 rounded-3xl p-8 text-center text-zinc-500">
              <ImageIcon className="w-8 h-8 mx-auto mb-3 opacity-20" />
              <p className="text-sm font-medium">
                You haven't saved any templates yet.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
              {userMemes.map((meme) => (
                <div
                  key={meme.id}
                  className="group relative rounded-3xl overflow-hidden shadow-lg hover:shadow-2xl transition-all duration-300 bg-zinc-900 border border-white/10 flex flex-col hover:border-indigo-500/50"
                >
                  <Link
                    to={`/editor/${meme.id}`}
                    className="block aspect-square relative bg-zinc-950"
                  >
                    {meme.templateUrl ? (
                      <img
                        src={meme.templateUrl}
                        loading="lazy"
                        alt="template"
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-zinc-700 bg-zinc-900 font-medium text-xs">
                        Blank Canvas
                      </div>
                    )}
                  </Link>
                  <div className="absolute top-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                    <Link
                      to={`/editor/${meme.id}`}
                      className="p-2 bg-indigo-600/90 hover:bg-indigo-500 text-white rounded-full shadow-lg backdrop-blur-sm transition-colors text-xs flex items-center justify-center"
                    >
                      <Edit2 className="w-3 h-3" />
                    </Link>
                    <button
                      onClick={(e) => handleDeleteMeme(e, meme.id)}
                      className="p-2 bg-red-600/90 hover:bg-red-500 text-white rounded-full shadow-lg backdrop-blur-sm transition-colors text-xs flex items-center justify-center"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <div className="flex border-b border-white/10 mt-6 gap-6 px-2">
        <button
          onClick={() => setActiveTab("still")}
          className={`py-3 text-sm font-bold uppercase tracking-wider border-b-2 transition-all ${activeTab === "still" ? "border-indigo-500 text-indigo-400" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}
        >
          Still Templates
        </button>
        <button
          onClick={() => setActiveTab("gif")}
          className={`py-3 text-sm font-bold uppercase tracking-wider border-b-2 transition-all ${activeTab === "gif" ? "border-indigo-500 text-indigo-400" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}
        >
          Animated GIFs
        </button>
        <button
          onClick={() => setActiveTab("library")}
          className={`py-3 text-sm font-bold uppercase tracking-wider border-b-2 transition-all ${activeTab === "library" ? "border-indigo-500 text-indigo-400" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}
        >
          Library
        </button>
      </div>

      {activeTab === "still" && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between pt-4 gap-4">
          <h2 className="text-xl font-bold flex items-center gap-2 text-zinc-100 tracking-tight">
            <TrendingUp className="text-indigo-400 w-5 h-5" />
            {selectedTag !== "all"
              ? `${TRENDING_TAGS.find((t) => t.id === selectedTag)?.label || "Trending"} Templates`
              : "Trending Templates"}
          </h2>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <div className="flex items-center gap-2 bg-zinc-900 border border-white/10 rounded-lg p-1">
              <Filter className="w-4 h-4 text-zinc-500 ml-2" />
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortOption)}
                className="bg-transparent text-xs text-zinc-300 font-medium p-1 mr-2 outline-none cursor-pointer"
              >
                <option value="trending">Trending</option>
                {user && <option value="favorites">Favorites</option>}
                <option value="rating">Top Rated</option>
                <option value="recent">Recently Clicked</option>
                <option value="new">New</option>
                <option value="date_added">Date Added</option>
              </select>
            </div>

            <button
              onClick={() => fetchTrending(true)}
              className="flex items-center gap-2 px-3 py-2 bg-zinc-800 border border-white/10 rounded-lg hover:bg-zinc-700 text-xs font-bold uppercase tracking-wider transition-colors text-zinc-300"
              title="Refresh Trending"
            >
              <RefreshCw
                className={`w-4 h-4 ${loading ? "animate-spin" : ""}`}
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>

            <Link
              to="/editor/new"
              className="hidden lg:flex items-center gap-2 px-4 py-2 bg-zinc-800 border border-white/10 rounded-lg hover:bg-zinc-700 font-bold text-[11px] uppercase tracking-wider transition-colors text-zinc-300"
            >
              <ImageIcon className="w-4 h-4" /> Use Blank
            </Link>
            <button
              onClick={() => setShowUploadModal(true)}
              className="hidden lg:flex items-center gap-2 px-4 py-2 bg-indigo-600/20 border border-indigo-500/30 rounded-lg hover:bg-indigo-600/40 font-bold text-[11px] uppercase tracking-wider transition-colors text-indigo-300"
            >
              <Upload className="w-4 h-4" /> Upload
            </button>
          </div>
        </div>
      )}

      {activeTab === "still" &&
        ((loading || (searchingWeb && sortedAndFilteredTemplates.length === 0)) ? (
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-6">
            {[...Array(10)].map((_, i) => (
              <div
                key={i}
                className="aspect-square bg-zinc-900 rounded-3xl animate-pulse border border-white/5"
              ></div>
            ))}
          </div>
        ) : sortedAndFilteredTemplates.length === 0 && !searchingWeb ? (
          <div className="flex flex-col items-center justify-center p-12 bg-zinc-900 border border-white/10 rounded-3xl gap-4 col-span-full mt-4">
            <Search className="w-12 h-12 text-zinc-500 mb-4" />
            <h3 className="text-xl font-bold text-white text-center">
              {search
                ? `No local templates found for "${search}"`
                : `No templates found in "${TRENDING_TAGS.find((t) => t.id === selectedTag)?.label || "Category"}"`}
            </h3>
            <p className="text-zinc-400 text-center max-w-md">
              {selectedTag !== "all"
                ? "Try picking a different trending category or resetting your tag filter."
                : "Search the wider web or create one instantly with AI."}
            </p>

            <div className="flex flex-col sm:flex-row flex-wrap justify-center gap-3 mt-6">
              {selectedTag !== "all" && (
                <button
                  onClick={handleClearFilters}
                  className="px-6 py-3 bg-zinc-800 hover:bg-zinc-700 text-white rounded-xl font-bold transition-all border border-white/10"
                >
                  Show All Templates
                </button>
              )}
              {search.trim() && (
                <button
                  onClick={() => void runAgentSearch(search, "still")}
                  disabled={agentLoading}
                  className="flex items-center justify-center gap-2 px-6 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold transition-all shadow-lg shadow-indigo-500/20 disabled:opacity-50"
                >
                  <Bot className="w-5 h-5" />
                  {agentLoading ? "Asking Agent..." : "Ask AI Search Agent"}
                </button>
              )}
              <button
                onClick={searchWeb}
                disabled={searchingWeb || generatingAI}
                className="px-6 py-3 bg-zinc-800 hover:bg-zinc-700 text-white rounded-xl font-bold transition-all border border-white/10 disabled:opacity-50"
              >
                {searchingWeb ? "Searching Web..." : "Search Web for Templates"}
              </button>
              {webResultFetched && (
                <button
                  onClick={generateMemeAI}
                  disabled={generatingAI || searchingWeb}
                  className="flex items-center gap-2 px-6 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold transition-all shadow-lg shadow-indigo-500/20 disabled:opacity-50"
                >
                  <Sparkles className="w-5 h-5" />
                  {generatingAI ? "Generating..." : "Generate with AI"}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-6">
            {sortedAndFilteredTemplates.map((t) => (
              <TemplateCard
                key={t.id}
                template={t}
                isFavorited={!!favorites[t.id]}
                user={user}
                votes={votes[t.id]}
                onVote={handleVote}
                onFavorite={toggleFavorite}
                onMarkRecent={markRecent}
              />
            ))}
          </div>
        ))}

      {activeTab === "gif" && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between pt-4 gap-4">
          <h2 className="text-xl font-bold flex items-center gap-2 text-zinc-100 tracking-tight">
            <TrendingUp className="text-indigo-400 w-5 h-5" />
            {selectedTag !== "all"
              ? `${TRENDING_TAGS.find((t) => t.id === selectedTag)?.label || "Trending"} GIFs`
              : "Trending Animated GIFs"}
          </h2>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <div className="flex items-center gap-2 bg-zinc-900 border border-white/10 rounded-lg p-1">
              <Filter className="w-4 h-4 text-zinc-500 ml-2" />
              <select
                value={gifSortBy}
                onChange={(e) => setGifSortBy(e.target.value as SortOption)}
                className="bg-transparent text-xs text-zinc-300 font-medium p-1 mr-2 outline-none cursor-pointer"
              >
                <option value="trending">Trending</option>
                {user && <option value="favorites">Favorites</option>}
                <option value="rating">Top Rated</option>
                <option value="recent">Recently Clicked</option>
                <option value="new">New</option>
                <option value="date_added">Date Added</option>
              </select>
            </div>

            <button
              onClick={() => {
                // To force a refetch of existing query, we can temporarily toggle searching state
                setLoadingGifs(true);
                // The useEffect will catch it if we update something, or just refetch directly here
                const fetchGifs = async () => {
                  try {
                    const query = deferredSearch.trim() || "trending meme";
                    const res = await fetch(
                      `/api/search-gifs?q=${encodeURIComponent(query)}&force=true`,
                    );
                    const data = await res.json();
                    if (data.success) {
                      setGifs(data.gifs || []);
                      setGifPage(1);
                    }
                  } catch (e) {
                    console.error("Failed to refetch gifs", e);
                  } finally {
                    setLoadingGifs(false);
                  }
                };
                fetchGifs();
              }}
              className="flex items-center gap-2 px-3 py-2 bg-zinc-800 border border-white/10 rounded-lg hover:bg-zinc-700 text-xs font-bold uppercase tracking-wider transition-colors text-zinc-300"
              title="Refresh Trending GIFs"
            >
              <RefreshCw
                className={`w-4 h-4 ${loadingGifs ? "animate-spin" : ""}`}
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>

            <Link
              to="/editor/new"
              className="hidden lg:flex items-center gap-2 px-4 py-2 bg-zinc-800 border border-white/10 rounded-lg hover:bg-zinc-700 font-bold text-[11px] uppercase tracking-wider transition-colors text-zinc-300"
            >
              <ImageIcon className="w-4 h-4" /> Use Blank
            </Link>
            <button
              onClick={() => setShowUploadModal(true)}
              className="hidden lg:flex items-center gap-2 px-4 py-2 bg-indigo-600/20 border border-indigo-500/30 rounded-lg hover:bg-indigo-600/40 font-bold text-[11px] uppercase tracking-wider transition-colors text-indigo-300"
            >
              <Upload className="w-4 h-4" /> Upload
            </button>
          </div>
        </div>
      )}

      {activeTab === "gif" &&
        ((loadingGifs && gifs.length === 0) || (searchingWeb && sortedAndFilteredGifs.length === 0) ? (
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-6 mt-6">
            {[...Array(10)].map((_, i) => (
              <div
                key={i}
                className="aspect-square bg-zinc-900 rounded-3xl animate-pulse border border-white/5"
              ></div>
            ))}
          </div>
        ) : sortedAndFilteredGifs.length === 0 && !loadingGifs && !searchingWeb ? (
          <div className="flex flex-col items-center justify-center p-12 bg-zinc-900 border border-white/10 rounded-3xl gap-4 col-span-full mt-6">
            <Search className="w-12 h-12 text-zinc-500 mb-4" />
            <h3 className="text-xl font-bold text-white text-center">
              No local GIFs found for "{search}"
            </h3>
            <p className="text-zinc-400 text-center max-w-md">
              Search the wider web or create one instantly with AI.
            </p>

            <div className="flex flex-col sm:flex-row flex-wrap justify-center gap-3 mt-6">
              {search.trim() && (
                <button
                  onClick={() => void runAgentSearch(search, "gif")}
                  disabled={agentLoading}
                  className="flex items-center justify-center gap-2 px-6 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold transition-all shadow-lg shadow-indigo-500/20 disabled:opacity-50"
                >
                  <Bot className="w-5 h-5" />
                  {agentLoading ? "Asking Agent..." : "Ask AI Search Agent"}
                </button>
              )}
              <button
                onClick={searchWeb}
                disabled={searchingWeb || generatingAI}
                className="px-6 py-3 bg-zinc-800 hover:bg-zinc-700 text-white rounded-xl font-bold transition-all border border-white/10 disabled:opacity-50"
              >
                {searchingWeb ? "Searching Web..." : "Search Web for GIFs"}
              </button>
              {webResultFetched && (
                <button
                  onClick={generateMemeAI}
                  disabled={generatingAI || searchingWeb}
                  className="flex items-center gap-2 px-6 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold transition-all shadow-lg shadow-indigo-500/20 disabled:opacity-50"
                >
                  <Sparkles className="w-5 h-5" />
                  {generatingAI ? "Generating..." : "Generate with AI"}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-6 mt-6">
            {sortedAndFilteredGifs.map((t) => (
              <TemplateCard
                key={t.id}
                template={t}
                isFavorited={!!favorites[t.id]}
                user={user}
                votes={votes[t.id]}
                onVote={handleVote}
                onFavorite={toggleFavorite}
                onMarkRecent={markRecent}
              />
            ))}
          </div>
        ))}

      {activeTab === "gif" && gifs.length > 0 && (
        <InfiniteScrollLoader
          hasMore={!!nextGifPos}
          loading={loadingGifs}
          onLoadMore={fetchMoreGifs}
        />
      )}

      {activeTab === "library" && (
        <div className="pt-4 space-y-8">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <h2 className="text-xl font-bold flex items-center gap-2 text-zinc-100 tracking-tight">
              <BookMarked className="text-indigo-400 w-5 h-5" /> Local GIF Library
            </h2>
            <div className="flex items-center gap-3">
              {isImporting ? (
                <div className="flex items-center gap-3 bg-zinc-800 px-4 py-2 rounded-lg border border-white/10">
                  <Loader2 className="w-4 h-4 text-indigo-400 animate-spin" />
                  <span className="text-sm font-bold text-zinc-300">
                    Importing {importProgress.current} / {importProgress.total}
                  </span>
                  <div className="w-24 h-1.5 bg-zinc-700 rounded-full overflow-hidden ml-2">
                    <div 
                      className="h-full bg-indigo-500 transition-all duration-300" 
                      style={{ width: `${(importProgress.current / importProgress.total) * 100}%` }}
                    />
                  </div>
                </div>
              ) : (
                <button
                  onClick={importBookmarks}
                  className="flex items-center gap-2 bg-indigo-600/20 hover:bg-indigo-600/40 text-indigo-400 hover:text-indigo-300 px-4 py-2 rounded-lg text-sm font-bold uppercase tracking-wider transition-all border border-indigo-500/30"
                >
                  <Download className="w-4 h-4" /> Import {BOOKMARKS.length} Bookmarks
                </button>
              )}
              
              {savedGifs && savedGifs.length > 0 && !isImporting && (
                <button
                  onClick={clearLibrary}
                  className="flex items-center gap-2 bg-red-600/20 hover:bg-red-600/40 text-red-400 hover:text-red-300 px-4 py-2 rounded-lg text-sm font-bold uppercase tracking-wider transition-all border border-red-500/30"
                >
                  <Trash2 className="w-4 h-4" /> Clear
                </button>
              )}
            </div>
          </div>

          {savedGifs && savedGifs.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
              {savedGifs.map((gif) => (
                <div key={gif.id} className="relative group bg-zinc-900 rounded-xl overflow-hidden border border-white/10">
                  <img
                    src={gif.url || gif.previewUrl}
                    alt={gif.title || gif.query}
                    className="w-full h-32 object-cover"
                  />
                  <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col justify-end p-3">
                    <p className="text-xs text-white font-medium line-clamp-2 mb-2">{gif.query}</p>
                    <Link
                      to={`/editor/gif?id=${gif.tenorId}&url=${encodeURIComponent(gif.url)}&title=${encodeURIComponent(gif.title)}`}
                      className="bg-indigo-500 text-white text-xs font-bold uppercase tracking-wider py-1.5 rounded-lg text-center hover:bg-indigo-600 transition-colors"
                    >
                      Use GIF
                    </Link>
                  </div>
                  <div className="absolute top-2 left-2 bg-black/60 p-1 rounded-md">
                    <CheckCircle2 className="w-3 h-3 text-indigo-400" />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-12 bg-zinc-900/50 rounded-2xl border border-white/5 border-dashed">
              <Download className="w-12 h-12 text-zinc-600 mx-auto mb-4" />
              <h3 className="text-lg font-bold text-zinc-300 mb-2">Library is Empty</h3>
              <p className="text-zinc-500 max-w-sm mx-auto mb-6">
                Click the import button above to fetch and save GIFs for all your bookmarks locally.
              </p>
            </div>
          )}

          {(() => {
            const importedQueries = new Set(savedGifs?.map(g => g.query) || []);
            const pendingBookmarks = BOOKMARKS.filter(b => !importedQueries.has(b));
            
            if (pendingBookmarks.length === 0) return null;
            
            return (
              <div className="pt-8 border-t border-white/10">
                <h3 className="text-sm font-bold text-zinc-500 uppercase tracking-wider mb-4">
                  Pending Bookmarks ({pendingBookmarks.length})
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                  {pendingBookmarks.map((bookmark, idx) => (
                    <button
                      key={idx}
                      onClick={() => {
                        setSearch(bookmark);
                        setActiveTab("gif");
                      }}
                      className="bg-zinc-800/50 hover:bg-zinc-700/80 p-4 rounded-xl text-left border border-white/5 hover:border-indigo-500/50 transition-all group flex items-start gap-3"
                    >
                      <div className="bg-indigo-500/10 p-2 rounded-lg text-indigo-400 group-hover:scale-110 group-hover:bg-indigo-500 group-hover:text-white transition-all">
                        <Search className="w-4 h-4" />
                      </div>
                      <div className="flex-1">
                        <p className="text-sm font-medium text-zinc-300 group-hover:text-white line-clamp-2 leading-relaxed">
                          {bookmark}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>
      )}
      {showUploadModal && (
        <UploadTemplateModal
          isOpen={showUploadModal}
          onClose={() => setShowUploadModal(false)}
          onUploadSuccess={(template) => {
            setTemplates((prev) => [template, ...prev]);
            toast.success("Template added to library!");
          }}
        />
      )}

      {showAgentApiModal && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="agent-api-title"
          onClick={() => setShowAgentApiModal(false)}
        >
          <div
            className="w-full max-w-xl bg-zinc-900 border border-white/10 rounded-2xl p-6 space-y-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <div className="flex items-center gap-2.5">
                <Bot className="w-5 h-5 text-indigo-400" />
                <h2
                  id="agent-api-title"
                  className="text-lg font-bold text-white"
                >
                  AI Agent Search Endpoints &amp; WebMCP
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowAgentApiModal(false)}
                className="p-1.5 text-zinc-400 hover:text-white rounded-lg transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-zinc-300 leading-relaxed">
              External AI agents, MCP clients, and browser agents can query
              MemeForge search directly via JSON endpoints or browser WebMCP
              tools.
            </p>

            <div className="space-y-2.5">
              {[
                {
                  label: "Semantic Search",
                  method: "POST",
                  path: "/api/agent/search",
                },
                {
                  label: "Tool Schemas",
                  method: "GET",
                  path: "/api/agent/tools",
                },
                {
                  label: "Agent Manifest",
                  method: "GET",
                  path: "/.well-known/agent.json",
                },
                {
                  label: "Template Catalog",
                  method: "GET",
                  path: "/api/templates",
                },
              ].map((ep) => {
                const fullUrl = `${window.location.origin}${ep.path}`;
                return (
                  <div
                    key={ep.path}
                    className="flex items-center justify-between gap-3 bg-zinc-950 border border-white/10 rounded-xl px-3.5 py-2.5"
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-zinc-200">
                        {ep.label}{" "}
                        <span className="text-indigo-400 font-mono ml-1">
                          {ep.method}
                        </span>
                      </p>
                      <p className="text-xs font-mono text-zinc-400 truncate">
                        {ep.path}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyAgentText(ep.label, fullUrl)}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                    >
                      {copiedEndpoint === ep.label ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          Copy URL
                        </>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="bg-zinc-950 border border-white/10 rounded-xl p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-300">
                  Example Request
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void copyAgentText(
                      "cURL",
                      `curl -X POST "${window.location.origin}/api/agent/search" -H "Content-Type: application/json" -d '{"query":"debugging production bug at 3am","type":"all"}'`,
                    )
                  }
                  className="text-xs font-semibold text-indigo-400 hover:text-indigo-300"
                >
                  Copy cURL
                </button>
              </div>
              <pre className="text-[11px] font-mono text-zinc-400 overflow-x-auto leading-relaxed">
{`POST /api/agent/search
{ "query": "debugging production bug at 3am", "type": "all" }`}
              </pre>
            </div>

            <div className="flex items-center justify-between text-xs text-zinc-400 pt-1">
              <span>
                Browser WebMCP:{" "}
                <strong className="text-zinc-200">
                  {isWebMCPSupported()
                    ? "Active (4 tools registered)"
                    : "Standby (no navigator.modelContext in this browser)"}
                </strong>
              </span>
              <a
                href="/api/agent/tools"
                target="_blank"
                rel="noopener noreferrer"
                className="text-indigo-400 hover:text-indigo-300 font-semibold whitespace-nowrap"
              >
                Open JSON Schema
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
