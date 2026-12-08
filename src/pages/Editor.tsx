import { useEffect, useRef, useState, useCallback, useMemo, memo } from "react";
import { useParams, useLocation, useNavigate, useSearchParams } from "react-router";
import {
  Stage,
  Layer,
  Image as KonvaImage,
  Text as KonvaText,
  Transformer,
  Rect,
  Shape,
} from "react-konva";
import useImage from "use-image";
import { v4 as uuidv4 } from "uuid";
import {
  Type,
  Download,
  Share2,
  Users,
  Save,
  ImagePlus,
  Undo,
  Redo,
  Copy,
  Trash2,
  ArrowUpToLine,
  ArrowDownToLine,
  ArrowUp,
  ArrowDown,
  ImageIcon,
  Camera,
  Sparkles,
  X,
  Grid3X3,
  ZoomIn,
  ZoomOut,
  Maximize,
  CloudUpload,
  RotateCw,
  Stamp,
  Link2,
  Check,
  Wand2,
  RefreshCw,
} from "lucide-react";
import { io, Socket } from "socket.io-client";
import { useAuth } from "../contexts/AuthContext";
import { db } from "../lib/firebase";
import { doc, setDoc, getDoc } from "firebase/firestore";
import {
  handleFirestoreError,
  OperationType,
} from "../lib/firebaseErrorHandler";
import { toast } from "sonner";
import Konva from "konva";

import type { CanvasObject } from "../types/canvas";
import { CanvasImage, CanvasText, AIPromptInput, AIMemeChatInput } from "../components/editor/CanvasElements";
import { ExportModal } from "../components/editor/ExportModal";
import { CloseModal } from "../components/editor/CloseModal";
import {
  ShareModal,
  decodeShareState,
  encodeShareState,
  copyImageBlobToClipboard,
  copyTextWithFallback,
  type RenderedMemeSnapshot,
} from "../components/editor/ShareModal";
import {
  FontPickerDropdown,
  ensureFontLoaded,
} from "../components/editor/FontPickerDropdown";
import { saveRecentCreation, recordMetricEvent } from "../lib/localStorage";
import { useVotes } from "../contexts/VotesContext";
import { fetchWithRetry } from "../lib/apiClient";

function useResilientImage(rawUrl: string | null | undefined) {
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setAttempt(0);
  }, [rawUrl]);

  const candidates: Array<{ url: string; crossOrigin?: "anonymous" }> = [];
  if (rawUrl) {
    if (
      rawUrl.startsWith("data:") ||
      rawUrl.startsWith("blob:") ||
      rawUrl.startsWith("/")
    ) {
      candidates.push({ url: rawUrl });
    } else {
      candidates.push({
        url: `https://images.weserv.nl/?url=${encodeURIComponent(rawUrl)}&output=webp`,
        crossOrigin: "anonymous",
      });
      if (rawUrl.startsWith("https://")) {
        candidates.push({
          url: `/api/proxy-image?url=${encodeURIComponent(rawUrl)}`,
          crossOrigin: "anonymous",
        });
      }
      candidates.push({ url: rawUrl, crossOrigin: "anonymous" });
      candidates.push({ url: rawUrl });
    }
  }

  const current = candidates[attempt] || { url: "", crossOrigin: undefined };
  const [image, status] = useImage(current.url, current.crossOrigin);

  useEffect(() => {
    if (status === "failed" && attempt < candidates.length - 1) {
      setAttempt((prev) => prev + 1);
    }
  }, [status, attempt, candidates.length]);

  return [image, status] as const;
}

export default function Editor({
  template: propTemplate,
  templateId: propTemplateId,
  isCollab = false,
  roomId: propRoomId,
  initialObjects = [],
  onClose,
}: any) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  // "Use GIF" links from Home land on /editor/gif?id=..&url=..&title=.. with no
  // router state - build the template from the query params so the GIF loads.
  const gifTemplate = id === "gif" && searchParams.get("url")
    ? {
        id: searchParams.get("id") || "gif",
        name: searchParams.get("title") || "GIF Template",
        url: searchParams.get("url") as string,
        width: 500,
        height: 500,
        box_count: 2,
        is_video: true,
      }
    : undefined;
  const template = propTemplate || location.state?.template || gifTemplate;
  const templateId = propTemplateId || template?.id || (id?.startsWith("template_") ? id.replace("template_", "") : undefined);
  const [isRoom, setIsRoom] = useState(Boolean(propRoomId || (id && !id.startsWith("template_"))));
  const [roomId] = useState(() => propRoomId || (id && !id.startsWith("template_") && id !== "new" ? id : uuidv4()));

  const [saving, setSaving] = useState(false);
  const [isGridEnabled, setIsGridEnabled] = useState(false);
  const { votes, handleVote } = useVotes();
  const currentVoteData = templateId ? votes[templateId] : null;
  const hasUpvoted = Boolean(user && currentVoteData?.upvoters?.includes(user.uid));
  const hasDownvoted = Boolean(user && currentVoteData?.downvoters?.includes(user.uid));
  const score = (currentVoteData?.upvoters?.length || 0) - (currentVoteData?.downvoters?.length || 0);

  const [objects, setObjects] = useState<CanvasObject[]>(initialObjects);
  const objectsRef = useRef(objects);
  useEffect(() => { objectsRef.current = objects; }, [objects]);

  const [history, setHistory] = useState<CanvasObject[][]>([initialObjects]);
  const [historyStep, setHistoryStep] = useState(0);
  const historyStepRef = useRef(0);
  
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [zoomLevel, setZoomLevel] = useState<"fit" | number>("fit");
  const [stagePos, setStagePos] = useState({ x: 0, y: 0 });
  
  const [socket, setSocket] = useState<Socket | null>(null);
  const [collabUsers, setCollabUsers] = useState<any[]>([]);
  
  const [isExporting, setIsExporting] = useState(false);

  const [bgImage] = useResilientImage(template?.url);

  const lastCenterRef = useRef<{ x: number; y: number } | null>(null);
  const lastDistRef = useRef<number>(0);
  const [isBackgroundAnimatedGif, setIsBackgroundAnimatedGif] = useState(
    template?.is_video || false,
  );
  const [exportFormat, setExportFormat] = useState<
    "image/png" | "image/jpeg" | "image/gif" | "image/webp"
  >(template?.is_video ? "image/gif" : "image/png");
  const [exportScale, setExportScale] = useState<number>(1);
  const [exportQuality, setExportQuality] = useState<number>(0.9);
  const [showExportModal, setShowExportModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [quickCopyingImage, setQuickCopyingImage] = useState(false);
  const [quickCopiedLink, setQuickCopiedLink] = useState(false);
  const [activeFont, setActiveFont] = useState<string>("'Anton', Impact, sans-serif");
  const [generatingAI, setGeneratingAI] = useState(false);
  const [suggestingCaptions, setSuggestingCaptions] = useState(false);
  const [captionTopic, setCaptionTopic] = useState("");
  const [captionSuggestions, setCaptionSuggestions] = useState<
    Array<{ angle: string; topText: string; bottomText: string }>
  >([]);
  const [captionObservation, setCaptionObservation] = useState("");
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState<number | null>(null);
  const [captionError, setCaptionError] = useState<string | null>(null);
  const [watermark, setWatermark] = useState({
    enabled: false,
    text: "MemeForge",
    opacity: 0.75,
    position: "bottom-right",
  });
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [showCloseModal, setShowCloseModal] = useState(false);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const markDirty = useCallback(() => setHasUnsavedChanges(true), []);

  const pushToHistory = useCallback((newObjects: CanvasObject[]) => {
    setHistory((prev) => {
      const MAX_HISTORY = 30;
      let upToCurrent = prev.slice(0, historyStepRef.current + 1);
      if (upToCurrent.length >= MAX_HISTORY) {
        upToCurrent = upToCurrent.slice(upToCurrent.length - MAX_HISTORY + 1);
      }
      return [...upToCurrent, newObjects];
    });
    setHistoryStep((prev) => {
      const MAX_HISTORY = 30;
      const next = prev + 1;
      const newStep = next >= MAX_HISTORY ? MAX_HISTORY - 1 : next;
      historyStepRef.current = newStep;
      return newStep;
    });
  }, []);

  const handleUndo = useCallback(() => {
    if (historyStepRef.current > 0) {
      const prevStep = historyStepRef.current - 1;
      const previousState = history[prevStep];
      setObjects(previousState);
      setHistoryStep(prevStep);
      historyStepRef.current = prevStep;
      if (socket) socket.emit("canvas-update", roomId, previousState);
      markDirty();
    }
  }, [history, socket, roomId, markDirty]);

  const handleRedo = useCallback(() => {
    if (historyStepRef.current < history.length - 1) {
      const nextStep = historyStepRef.current + 1;
      const nextState = history[nextStep];
      setObjects(nextState);
      setHistoryStep(nextStep);
      historyStepRef.current = nextStep;
      if (socket) socket.emit("canvas-update", roomId, nextState);
      markDirty();
    }
  }, [history, socket, roomId, markDirty]);

  const stageRef = useRef<any>(null);
  const trRef = useRef<any>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState({
    width: 800,
    height: 600,
  });
  const [logicalSize, setLogicalSize] = useState({ width: 800, height: 800 });
  const [uploadedImageUrl, setUploadedImageUrl] = useState<string | null>(null);
  const [upImage] = useResilientImage(uploadedImageUrl);

  useEffect(() => {
    if (bgImage) {
      setLogicalSize({ width: bgImage.width || 800, height: bgImage.height || 800 });
    } else if (upImage) {
      setLogicalSize({ width: upImage.width || 800, height: upImage.height || 800 });
    }
    const currentUrl = uploadedImageUrl || template?.url;
    setIsBackgroundAnimatedGif(
      template?.is_video || currentUrl?.toLowerCase()?.includes(".gif"),
    );
  }, [bgImage, upImage, uploadedImageUrl, template]);

  useEffect(() => {
    // Restore meme state if opened from a self-contained ?share= link
    const params = new URLSearchParams(location.search);
    const sharedParam = params.get("share");
    if (sharedParam) {
      const decoded = decodeShareState(sharedParam);
      if (decoded) {
        if (decoded.t) setUploadedImageUrl(decoded.t);
        if (decoded.o && Array.isArray(decoded.o)) {
          setObjects(decoded.o);
          setHistory([decoded.o]);
          setHistoryStep(0);
          historyStepRef.current = 0;
        }
        if (decoded.w) setWatermark(decoded.w);
        return;
      }
    }

    // If it's an existing room (not template_), fetch from Firestore
    if (!db || db.app.options.projectId === "MOCK") return;
    if (isRoom && id && id !== "new") {
      getDoc(doc(db, "memes", id))
        .then((snap) => {
          if (snap.exists()) {
            const data = snap.data();
            if (data.objects) {
              setObjects(data.objects);
              setHistory([data.objects]);
              setHistoryStep(0);
              historyStepRef.current = 0;
            }
            if (data.templateUrl) setUploadedImageUrl(data.templateUrl);
            if (data.watermark) setWatermark(data.watermark);
          }
        })
        .catch((err) => {
          handleFirestoreError(err, OperationType.GET, `memes/${id}`);
        });
    }

    // Replace URL to reflect current room to share
    if (!isRoom || id === "new") {
      window.history.replaceState(null, "", `/editor/${roomId}`);
      setIsRoom(true);
    }
  }, [id, isRoom, location.search]);

  const initialTextsParam = location.state?.initialTexts as
    | Array<{ text: string; position?: "top" | "bottom" }>
    | undefined;
  const appliedInitialTextsRef = useRef(false);

  useEffect(() => {
    if (appliedInitialTextsRef.current) return;
    if (!initialTextsParam || initialTextsParam.length === 0) return;
    const params = new URLSearchParams(location.search);
    if (params.get("share")) return;
    if (objectsRef.current.length > 0) return;
    if (template?.url && !bgImage) return;

    const width = bgImage?.width || template?.width || 800;
    const height = bgImage?.height || template?.height || 800;
    const fontSize = Math.max(30, Math.min(54, Math.round(width / 15)));

    const prefilled: CanvasObject[] = initialTextsParam
      .filter((item) => item?.text?.trim())
      .map((item, idx) => {
        const pos = item.position || (idx === 0 ? "top" : "bottom");
        const y =
          pos === "bottom"
            ? Math.max(40, height - fontSize * 1.8)
            : Math.max(24, Math.round(height * 0.05));
        return {
          id: uuidv4(),
          type: "text",
          x: Math.max(24, Math.round(width * 0.08)),
          y,
          text: item.text.trim().toUpperCase(),
          fontSize,
          fontFamily: activeFont,
          fill: "#ffffff",
          stroke: "#000000",
          strokeWidth: 2,
          draggable: true,
        };
      });

    if (prefilled.length > 0) {
      appliedInitialTextsRef.current = true;
      setObjects(prefilled);
      setHistory([prefilled]);
      setHistoryStep(0);
      historyStepRef.current = 0;
      setSelectedId(prefilled[0].id);
      ensureFontLoaded(activeFont).then(() => {
        stageRef.current?.batchDraw();
      });
    }
  }, [
    initialTextsParam,
    location.search,
    template?.url,
    template?.width,
    template?.height,
    bgImage,
    activeFont,
  ]);

  const userName = user?.displayName || "Anonymous";
  const userPhoto = user?.photoURL;

  useEffect(() => {
    const s = io(window.location.origin);
    setSocket(s);

    if (roomId) {
      s.emit("join-room", roomId, {
        name: userName,
        photo: userPhoto,
      });
    }

    s.on("room-state", (state: any) => {
      if (state.objects && state.objects.length > 0) {
        setObjects(state.objects);
        setHistory([state.objects]);
        setHistoryStep(0);
        historyStepRef.current = 0;
      }
    });

    s.on("canvas-updated", (newObjects: CanvasObject[]) => {
      setObjects(newObjects);
    });

    return () => {
      s.disconnect();
    };
  }, [roomId, userName, userPhoto]);

  useEffect(() => {
    let animationFrameId: number;
    let timeoutId: NodeJS.Timeout;
    
    const updateSize = () => {
      if (containerRef.current) {
        setContainerSize({
          width: containerRef.current.clientWidth,
          height: containerRef.current.clientHeight,
        });
      }
    };
    
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = requestAnimationFrame(() => {
        updateSize();
      });
    });

    if (containerRef.current) {
      observer.observe(containerRef.current);
    }
    
    const handleWindowResize = () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        updateSize();
      }, 50);
    };
    window.addEventListener("resize", handleWindowResize);

    return () => {
      cancelAnimationFrame(animationFrameId);
      clearTimeout(timeoutId);
      window.removeEventListener("resize", handleWindowResize);
      observer.disconnect();
    };
  }, []);

  // Auto-save to local history in idle time to avoid main-thread canvas export stutters
  useEffect(() => {
    if (!hasUnsavedChanges || !stageRef.current) return;

    let idleId: number | null = null;
    const localTimer = setTimeout(() => {
      const saveSnapshot = () => {
        try {
          const title = template?.name || "Custom Meme";
          let thumbUrl = uploadedImageUrl || template?.url || "";

          if (stageRef.current) {
            try {
              thumbUrl = stageRef.current.toDataURL({
                pixelRatio: 150 / Math.max(stageRef.current.width() || 1, stageRef.current.height() || 1),
                mimeType: "image/jpeg",
                quality: 0.5,
              });
            } catch {
              // Ignore CORS taint errors
            }
          }

          saveRecentCreation({
            id: roomId,
            title,
            thumbnailUrl: thumbUrl,
            createdAt: new Date().toISOString(),
          });
        } catch {}
      };

      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === "function") {
        idleId = win.requestIdleCallback(saveSnapshot, { timeout: 2000 });
      } else {
        saveSnapshot();
      }
    }, 3000);

    return () => {
      clearTimeout(localTimer);
      if (idleId !== null) {
        (window as any).cancelIdleCallback?.(idleId);
      }
    };
  }, [objects, hasUnsavedChanges, roomId, template?.name, template?.url, uploadedImageUrl]);

  useEffect(() => {
    // Only auto-save to cloud if signed in, not mocking, and there are actually unsaved changes
    if (!user || (!db || db.app.options.projectId === "MOCK") || !hasUnsavedChanges) {
      return; 
    }

    const timer = setTimeout(async () => {
      setSaving(true);
      try {
        const ref = doc(db, "memes", roomId);
        const snap = await getDoc(ref);
        
        // If it exists and user is not author, don't overwrite
        if (snap.exists() && snap.data().authorId !== user.uid) {
          setSaving(false);
          return;
        }

        await setDoc(
          ref,
          {
            objects,
            templateUrl: template?.url || uploadedImageUrl || null,
            authorId: snap.exists() ? snap.data().authorId : user.uid,
            createdAt: snap.exists()
              ? snap.data().createdAt
              : new Date().toISOString(),
          },
          { merge: true },
        );
        setHasUnsavedChanges(false);
      } catch (err) {
         handleFirestoreError(err, OperationType.WRITE, `memes/${roomId}`);
      } finally {
         setSaving(false);
      }
    }, 2000); // 2 second delay of inactivity
    
    return () => clearTimeout(timer);
  }, [objects, user, db, roomId, template?.url, uploadedImageUrl, hasUnsavedChanges]);

  const emitUpdate = useCallback(
    (newObjects: CanvasObject[], skipHistory = false, skipSocket = false) => {
      setObjects(newObjects);
      if (!skipHistory) {
        pushToHistory(newObjects);
      }
      markDirty();
      if (socket && !skipSocket) {
        socket.emit("canvas-update", roomId, newObjects);
      }
    },
    [socket, roomId, markDirty, pushToHistory],
  );

  const addText = useCallback(() => {
    const newId = uuidv4();
    const newObj: CanvasObject = {
      id: newId,
      type: "text",
      x: logicalSize.width / 2 - 50,
      y: logicalSize.height / 2 - 20,
      text: "Double click to edit",
      fontSize: 40,
      fontFamily: activeFont,
      fill: "#ffffff",
      stroke: "#000000",
      strokeWidth: 2,
      draggable: true,
    };
    const newObjs = [...objectsRef.current, newObj];
    emitUpdate(newObjs);
    setSelectedId(newId);
    ensureFontLoaded(activeFont).then(() => {
      stageRef.current?.batchDraw();
    });
  }, [logicalSize, emitUpdate, activeFont]);

  const handleSelectFont = useCallback(
    (fontFamily: string) => {
      setActiveFont(fontFamily);
      const selectedObj = objectsRef.current.find((o) => o.id === selectedId);
      if (selectedObj && selectedObj.type === "text") {
        const newObjs = objectsRef.current.map((o) =>
          o.id === selectedId ? { ...o, fontFamily } : o,
        );
        emitUpdate(newObjs);
      }
      ensureFontLoaded(fontFamily).then(() => {
        if (trRef.current) trRef.current.forceUpdate();
        stageRef.current?.batchDraw();
      });
    },
    [selectedId, emitUpdate],
  );

  const handleApplyFontToAllText = useCallback(
    (fontFamily: string) => {
      const hasText = objectsRef.current.some((o) => o.type === "text");
      if (!hasText) return;
      const newObjs = objectsRef.current.map((o) =>
        o.type === "text" ? { ...o, fontFamily } : o,
      );
      emitUpdate(newObjs);
      ensureFontLoaded(fontFamily).then(() => {
        if (trRef.current) trRef.current.forceUpdate();
        stageRef.current?.batchDraw();
      });
      toast.success("Font applied to all text layers");
    },
    [emitUpdate],
  );

  const addImage = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) {
        try {
          const { default: imageCompression } =
            await import("browser-image-compression");
          const options = {
            maxSizeMB: 1,
            maxWidthOrHeight: 1200,
            useWebWorker: true,
            initialQuality: 0.8,
          };
          const compressedFile = await imageCompression(file, options);
          const reader = new FileReader();
          reader.onload = () => {
            const newObj: CanvasObject = {
              id: uuidv4(),
              type: "image",
              url: reader.result as string,
              x: logicalSize.width / 2 - 100,
              y: logicalSize.height / 2 - 100,
              scaleX: 1,
              scaleY: 1,
              draggable: true,
            };
            const newObjs = [...objectsRef.current, newObj];
            emitUpdate(newObjs);
          };
          reader.readAsDataURL(compressedFile);
        } catch (error) {
          console.error("Compression error:", error);
        }
      }
    },
    [logicalSize, emitUpdate],
  );

  const handleDragEnd = useCallback(
    (e: any) => {
      const id = e.target.id();
      const newObjs = objectsRef.current.map((o) => {
        if (o.id === id) {
          return { ...o, x: e.target.x(), y: e.target.y() };
        }
        return o;
      });
      emitUpdate(newObjs);
    },
    [emitUpdate],
  );

  const handleTransformEnd = useCallback(() => {
    const node = stageRef.current.findOne(`#${selectedId}`);
    if (!node) return;
    const scaleX = node.scaleX();
    const scaleY = node.scaleY();

    const newObjs = objectsRef.current.map((o) => {
      if (o.id === selectedId) {
        if (o.type === "text") {
          node.scaleX(1);
          node.scaleY(1);
        }
        return {
          ...o,
          x: node.x(),
          y: node.y(),
          rotation: node.rotation(),
          scaleX: o.type === "text" ? 1 : scaleX,
          scaleY: o.type === "text" ? 1 : scaleY,
          fontSize:
            o.type === "text" && o.fontSize
              ? o.fontSize * Math.max(scaleX, scaleY)
              : undefined,
        };
      }
      return o;
    });
    emitUpdate(newObjs);
  }, [selectedId, emitUpdate]);

  const deselect = (e: any) => {
    const clickedOnEmpty =
      e.target === e.target.getStage() || e.target.hasName("bg");
    if (clickedOnEmpty) {
      setSelectedId(null);
    }
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const { default: imageCompression } =
          await import("browser-image-compression");
        const options = {
          maxSizeMB: 1,
          maxWidthOrHeight: 1200,
          useWebWorker: true,
          initialQuality: 0.8,
        };
        const compressedFile = await imageCompression(file, options);
        const reader = new FileReader();
        reader.onload = () => {
          setUploadedImageUrl(reader.result as string);
        };
        reader.readAsDataURL(compressedFile);
      } catch (error) {
        console.error("Compression error:", error);
      }
    }
  };

  const handleAIGenerateMeme = async (prompt: string) => {
    if (!prompt) return;
    setGeneratingAI(true);
    let newMemeData: any = null;
    let bgUrl: string | null = null;

    try {
      // 1. Get meme layout and background idea via chat-to-meme
      toast.info("Thinking of a meme idea...");
      const chatRes = await fetchWithRetry(
        "/api/chat-to-meme",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: prompt }),
        },
        { retries: 1, timeoutMs: 22000 },
      );
      if (!chatRes.ok) {
        const errorData = await chatRes.json().catch(() => null);
        let errMsg = errorData?.error || "Failed to chat-to-meme";
        if (errMsg.includes("dunning decision")) {
          errMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
        }
        throw new Error(errMsg);
      }
      const chatData = await chatRes.json();
      if (!chatData.success || !chatData.memeDraft) {
        let errMsg = chatData.error || "Invalid response from chat-to-meme";
        if (errMsg && typeof errMsg === 'string' && errMsg.includes("dunning decision")) {
          errMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
        }
        throw new Error(errMsg);
      }

      newMemeData = chatData.memeDraft;
      
      // 2. Generate the background image
      toast.info(`Generating image: ${newMemeData.backgroundPrompt}`);
      const bgRes = await fetchWithRetry(
        "/api/generate-meme",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: newMemeData.backgroundPrompt }),
        },
        { retries: 1, timeoutMs: 25000 },
      );
      if (!bgRes.ok) {
        const errorData = await bgRes.json().catch(() => null);
        let errMsg = errorData?.error || "Failed to generate background";
        if (errMsg.includes("dunning decision")) {
          errMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
        }
        throw new Error(errMsg);
      }
      const bgData = await bgRes.json();
      if (!bgData.success || !bgData.imageUrl) {
        let errMsg = bgData.error || "Failed to generate image";
        if (errMsg && typeof errMsg === 'string' && errMsg.includes("dunning decision")) {
          errMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
        }
        throw new Error(errMsg);
      }

      bgUrl = bgData.imageUrl;
      setUploadedImageUrl(bgUrl);
      
      // Give the image a sec to load to determine logical size, 
      // but we can generate objects array based on 600x600 layout
      const newObjs = newMemeData.texts.map((t: any) => ({
        id: uuidv4(),
        type: "text",
        x: t.x || 50,
        y: t.y || 50,
        text: t.text?.toUpperCase() || "",
        fontSize: 40,
        fontFamily: "Impact, sans-serif",
        fill: "#ffffff",
        stroke: "#000000",
        strokeWidth: 2,
        draggable: true,
      }));

      emitUpdate(newObjs);
      toast.success("Meme generated!");

    } catch (e: any) {
      console.error(e);
      toast.error(e.message || "Error generating meme");
    } finally {
      setGeneratingAI(false);
    }
  };

  const wrapMemeCaption = useCallback((rawText: string, maxChars = 24) => {
    const words = rawText.trim().toUpperCase().split(/\s+/);
    const lines: string[] = [];
    let current = "";
    for (const word of words) {
      const next = current ? `${current} ${word}` : word;
      if (current && next.length > maxChars) {
        lines.push(current);
        current = word;
      } else {
        current = next;
      }
    }
    if (current) lines.push(current);
    return lines.join("\n");
  }, []);

  const applyCaptionSuggestion = useCallback(
    (
      suggestion: { angle: string; topText: string; bottomText: string },
      index?: number,
    ) => {
      const width = logicalSize.width || 800;
      const height = logicalSize.height || 800;
      const fontSize = Math.max(28, Math.min(52, Math.round(width / 16)));
      const maxChars = Math.max(18, Math.round((width * 0.84) / (fontSize * 0.58)));
      const x = Math.max(20, Math.round(width * 0.06));

      const nextTextObjs: CanvasObject[] = [];
      if (suggestion.topText?.trim()) {
        nextTextObjs.push({
          id: uuidv4(),
          type: "text",
          x,
          y: Math.max(18, Math.round(height * 0.04)),
          text: wrapMemeCaption(suggestion.topText, maxChars),
          fontSize,
          fontFamily: activeFont,
          fill: "#ffffff",
          stroke: "#000000",
          strokeWidth: 2,
          draggable: true,
        });
      }
      if (suggestion.bottomText?.trim()) {
        const wrappedBottom = wrapMemeCaption(suggestion.bottomText, maxChars);
        const lineCount = wrappedBottom.split("\n").length;
        const bottomY = Math.max(
          Math.round(height * 0.55),
          Math.round(height - lineCount * fontSize * 1.18 - height * 0.04),
        );
        nextTextObjs.push({
          id: uuidv4(),
          type: "text",
          x,
          y: bottomY,
          text: wrappedBottom,
          fontSize,
          fontFamily: activeFont,
          fill: "#ffffff",
          stroke: "#000000",
          strokeWidth: 2,
          draggable: true,
        });
      }

      if (nextTextObjs.length === 0) return;

      const nonTextObjs = objectsRef.current.filter((o) => o.type !== "text");
      emitUpdate([...nonTextObjs, ...nextTextObjs]);
      setSelectedId(nextTextObjs[0].id);
      if (typeof index === "number") {
        setActiveSuggestionIdx(index);
      }
      ensureFontLoaded(activeFont).then(() => {
        stageRef.current?.batchDraw();
      });
    },
    [logicalSize.width, logicalSize.height, activeFont, emitUpdate, wrapMemeCaption],
  );

  const extractTemplateSnapshot = useCallback((): string | undefined => {
    const sourceImg = upImage || bgImage;
    if (!sourceImg) return undefined;
    try {
      const maxDim = 512;
      const w = sourceImg.naturalWidth || sourceImg.width || 512;
      const h = sourceImg.naturalHeight || sourceImg.height || 512;
      const scale = Math.min(1, maxDim / Math.max(w, h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return undefined;
      ctx.drawImage(sourceImg, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.8);
    } catch {
      return undefined;
    }
  }, [upImage, bgImage]);

  const handleGenerateMemeCaptions = useCallback(
    async (forceRefresh = false) => {
      if (suggestingCaptions) return;

      const imageBase64 = extractTemplateSnapshot();
      const imageUrl = uploadedImageUrl || template?.url;
      const templateName = template?.name;

      if (!imageBase64 && !imageUrl && !templateName && !captionTopic.trim()) {
        toast.info("Select a meme template, upload an image, or enter a topic first.");
        return;
      }

      setSuggestingCaptions(true);
      setCaptionError(null);

      try {
        const res = await fetchWithRetry(
          "/api/suggest-captions",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              templateName,
              imageUrl: !imageBase64 && imageUrl?.startsWith("https://") ? imageUrl : undefined,
              imageBase64,
              topic: captionTopic.trim() || undefined,
              boxCount: template?.box_count || 2,
              refresh: forceRefresh,
            }),
          },
          { retries: 1, timeoutMs: 22000 },
        );

        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to generate meme captions.");
        }

        const list = Array.isArray(data.suggestions) ? data.suggestions : [];
        if (list.length === 0) {
          throw new Error("Gemini did not return any captions for this template.");
        }

        setCaptionSuggestions(list);
        setCaptionObservation(data.templateObservation || "");
        applyCaptionSuggestion(list[0], 0);
        toast.success("Witty captions generated with Gemini!");
      } catch (err: any) {
        const msg =
          err?.name === "AbortError"
            ? "Caption request timed out. Please try again."
            : err?.message || "Failed to suggest captions.";
        setCaptionError(msg);
        toast.error(msg);
      } finally {
        setSuggestingCaptions(false);
      }
    },
    [
      suggestingCaptions,
      extractTemplateSnapshot,
      uploadedImageUrl,
      template?.url,
      template?.name,
      template?.box_count,
      captionTopic,
      applyCaptionSuggestion,
    ],
  );

  const handleAIGenerateBackground = async (prompt: string) => {
    if (!prompt) return;
    setGeneratingAI(true);
    try {
      const res = await fetchWithRetry(
        "/api/generate-meme",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: prompt }),
        },
        { retries: 1, timeoutMs: 25000 },
      );

      if (!res.ok) { const errorData = await res.json().catch(() => null); let errMsg = errorData?.error || "AI Generator request failed"; if (errMsg && typeof errMsg === "string" && errMsg.includes("dunning decision")) { errMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings."; } throw new Error(errMsg); }

      const data = await res.json();
      if (data.success && data.imageUrl) {
        setUploadedImageUrl(data.imageUrl);
      } else {
        toast.error(data.error || "Failed to generate image.");
      }
    } catch (e: any) {
      console.error(e);
      if (e.name === "AbortError") {
        toast.error("AI Generation timed out. Please try again.");
      } else {
        toast.error(e.message || "Error generating image.");
      }
    } finally {
      setGeneratingAI(false);
    }
  };

  const exportMeme = async (overrideFormat?: string) => {
    // clear selection first
    setSelectedId(null);
    setIsExporting(true);

    // Give react complete cycle to remove selection
    await new Promise((r) => setTimeout(r, 100));

    const finalFormat = overrideFormat || exportFormat;

    if (finalFormat === "image/gif") {
      try {
        const bgUrl = uploadedImageUrl || template?.url;
        if (!bgUrl) throw new Error("No background GIF to export");

        toast.info(
          "Generating GIF, please wait... (this might take a few seconds)",
        );
        const buffer = await fetch(bgUrl).then((r) => r.arrayBuffer());
        const { decodeFrames, encode } = await import("modern-gif");
        const frames = await decodeFrames(buffer);

        // Hide background image for pure text overlay
        const bgNode = stageRef.current.findOne(".bg-image-node");
        if (bgNode) bgNode.hide();

        const targetWidth = logicalSize.width * exportScale;
        const targetHeight = logicalSize.height * exportScale;

        const overlayDataUrl = stageRef.current.toDataURL({
          pixelRatio: exportScale / renderScale,
        });
        if (bgNode) bgNode.show();

        const worker = new Worker(new URL("../workers/gifEncoder.ts", import.meta.url), { type: "module" });
        
        worker.onmessage = (e) => {
          if (e.data.success) {
            const url = URL.createObjectURL(e.data.blob);
            const link = document.createElement("a");
            link.download = `meme-${roomId}.gif`;
            link.href = url;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
            toast.success("GIF exported!");
          } else {
            toast.error(e.data.error || "Failed to generate GIF");
          }
          setHasUnsavedChanges(false);
          setIsExporting(false);
          worker.terminate();
        };

        worker.onerror = (err) => {
          console.error(err);
          toast.error("An error occurred during GIF generation.");
          setHasUnsavedChanges(false);
          setIsExporting(false);
          worker.terminate();
        };

        worker.postMessage({
          targetWidth,
          targetHeight,
          frames,
          overlayDataUrl,
        });
      } catch (e: any) {
        toast.error("Failed to start GIF export: " + e.message);
        setHasUnsavedChanges(false);
        setIsExporting(false);
      }
    } else {
      const uri = stageRef.current.toDataURL({
        pixelRatio: exportScale / renderScale,
        mimeType: finalFormat,
        quality: (finalFormat === "image/jpeg" || finalFormat === "image/webp") ? exportQuality : undefined,
      });
      const ext = finalFormat.split('/')[1] || "png";
      const link = document.createElement("a");
      link.download = `meme-${roomId}.${ext}`;
      link.href = uri;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setHasUnsavedChanges(false);
      setIsExporting(false);
      if (roomId) {
        recordMetricEvent(roomId, template?.name || "Meme", "download");
      }
    }
  };

  const exportSelectedImage = () => {
    if (!selectedId) return;
    const node = stageRef.current.findOne(`#${selectedId}`);
    if (!node) return;

    const uri = node.toDataURL({
      mimeType: exportFormat,
      pixelRatio: exportScale,
      quality: (exportFormat === "image/jpeg" || exportFormat === "image/webp") ? exportQuality : undefined,
    });
    const ext = exportFormat.split('/')[1] || "png";
    const link = document.createElement("a");
    link.download = `exported-image-${selectedId}.${ext}`;
    link.href = uri;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const renderMemeSnapshot = useCallback(async (): Promise<RenderedMemeSnapshot | null> => {
    if (!stageRef.current) return null;
    setSelectedId(null);
    setIsExporting(true);
    await new Promise((r) => setTimeout(r, 80));

    try {
      const stage = stageRef.current;
      const scaleForFit = Math.max(
        0.1,
        Math.min(
          Math.max(10, containerSize.width - 40) / logicalSize.width,
          Math.max(10, containerSize.height - 40) / logicalSize.height,
        ),
      );
      const activeScale = zoomLevel === "fit" ? scaleForFit : zoomLevel;
      const activePos =
        zoomLevel === "fit"
          ? {
              x: (containerSize.width - logicalSize.width * scaleForFit) / 2,
              y: (containerSize.height - logicalSize.height * scaleForFit) / 2,
            }
          : stagePos;

      const dataUrl: string = stage.toDataURL({
        x: activePos.x,
        y: activePos.y,
        width: logicalSize.width * activeScale,
        height: logicalSize.height * activeScale,
        pixelRatio: exportScale / activeScale,
        mimeType: "image/png",
      });

      const response = await fetch(dataUrl);
      const blob = await response.blob();
      return {
        dataUrl,
        blob,
        width: Math.round(logicalSize.width * exportScale),
        height: Math.round(logicalSize.height * exportScale),
      };
    } catch (e) {
      console.error("Failed to render meme snapshot:", e);
      return null;
    } finally {
      setIsExporting(false);
    }
  }, [containerSize, logicalSize, zoomLevel, stagePos, exportScale]);

  const handleQuickCopyImage = async () => {
    setQuickCopyingImage(true);
    try {
      const snapshot = await renderMemeSnapshot();
      if (!snapshot) {
        toast.error("Could not render meme image.");
        return;
      }
      const res = await copyImageBlobToClipboard(snapshot.blob);
      if (res.ok) {
        toast.success("Meme image copied to clipboard!");
        if (roomId) {
          recordMetricEvent(roomId, template?.name || "Meme", "share");
        }
      } else {
        // Fallback: open Share modal so user can copy Data URL or share link
        toast.info("Direct image copy restricted — opening Share panel.");
        setShowShareModal(true);
      }
    } finally {
      setQuickCopyingImage(false);
    }
  };

  const handleQuickCopyShareLink = async () => {
    const baseUrl = `${window.location.origin}/editor/${roomId}`;
    const encoded = encodeShareState({
      t: template?.url || uploadedImageUrl || null,
      o: objects,
      w: watermark,
    });
    const url = encoded ? `${baseUrl}?share=${encoded}` : baseUrl;
    const ok = await copyTextWithFallback(url);
    if (ok) {
      setQuickCopiedLink(true);
      toast.success("Shareable meme link copied!");
      if (roomId) {
        recordMetricEvent(roomId, template?.name || "Meme", "share");
      }
      setTimeout(() => setQuickCopiedLink(false), 2000);
    } else {
      toast.error("Could not copy link.");
    }
  };

  const publishMemeForShare = async (): Promise<boolean> => {
    if (!user) {
      toast.error("Sign in to publish a short cloud link.");
      return false;
    }
    if (!db || db.app.options.projectId === "MOCK") {
      toast.error("Cloud storage is not configured.");
      return false;
    }
    setSaving(true);
    try {
      const ref = doc(db, "memes", roomId!);
      const snap = await getDoc(ref);
      if (snap.exists() && snap.data().authorId !== user.uid) {
        toast.error("You are not the author of this meme.");
        return false;
      }
      await setDoc(
        ref,
        {
          objects,
          templateUrl: template?.url || uploadedImageUrl || null,
          watermark,
          authorId: snap.exists() ? snap.data().authorId : user.uid,
          createdAt: snap.exists()
            ? snap.data().createdAt
            : new Date().toISOString(),
        },
        { merge: true },
      );
      setHasUnsavedChanges(false);
      return true;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `memes/${roomId}`);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const submitMemeToDatabase = async () => {
    if (!user) return toast.error("Must be signed in to submit!");
    if (!db || db.app.options.projectId === "MOCK") return toast.error("Firebase is not configured.");
    
    // clear selection first
    setSelectedId(null);
    setSaving(true);
    setIsExporting(true);
    await new Promise((r) => setTimeout(r, 100));

    const finalFormat = exportFormat === "image/gif" ? "image/png" : exportFormat; // fallback since dataurls for GIF are hard

    let uri = "";
    if (exportFormat === "image/gif") {
      uri = stageRef.current.toDataURL({
        pixelRatio: exportScale / renderScale,
        mimeType: "image/png",
      });
    } else {
      uri = stageRef.current.toDataURL({
        pixelRatio: exportScale / renderScale,
        mimeType: finalFormat,
        quality: (finalFormat === "image/jpeg" || finalFormat === "image/webp") ? exportQuality : undefined,
      });
    }
    
    setIsExporting(false);

    const docId = uuidv4();
    try {
      const ref = doc(db, "submissions", docId);
      await setDoc(ref, {
        userId: user.uid,
        userName: user.displayName || user.email || "Anonymous",
        memeUrl: uri,
        createdAt: new Date().toISOString(),
      });
      toast.success("Meme submitted to the database successfully!");
    } catch (e: any) {
      console.error(e);
      handleFirestoreError(e, OperationType.WRITE, `submissions/${docId}`);
    } finally {
      setSaving(false);
    }
  };

  const saveAsTemplateToFirebase = async () => {
    if (!user) return toast.error("Must be signed in to save as template!");
    if (!db || db.app.options.projectId === "MOCK") return toast.error("Firebase is not configured.");
    setSaving(true);
    const newTemplateId = uuidv4();
    try {
      const ref = doc(db, "memes", newTemplateId);
      await setDoc(
        ref,
        {
          objects,
          templateUrl: template?.url || uploadedImageUrl || null,
          authorId: user.uid,
          createdAt: new Date().toISOString(),
          isTemplate: true,
        }
      );
      setHasUnsavedChanges(false);
      toast.success("Saved as new personal template!");
      navigate(`/editor/${newTemplateId}`);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `memes/${newTemplateId}`);
    } finally {
      setSaving(false);
    }
  };

  const saveToFirebase = async () => {
    if (!user) return toast.error("Must be signed in to save!");
    if (!db || db.app.options.projectId === "MOCK") return toast.error("Firebase is not configured.");
    setSaving(true);
    try {
      const ref = doc(db, "memes", roomId!);
      const snap = await getDoc(ref);
      if (snap.exists() && snap.data().authorId !== user.uid) {
        toast.error("You are not the author of this meme!");
        setSaving(false);
        return;
      }
      await setDoc(
        ref,
        {
          objects,
          templateUrl: template?.url || uploadedImageUrl || null,
          authorId: snap.exists() ? snap.data().authorId : user.uid,
          createdAt: snap.exists()
            ? snap.data().createdAt
            : new Date().toISOString(),
        },
        { merge: true },
      );
      setHasUnsavedChanges(false);
      toast.success("Saved successfully!");
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `memes/${roomId}`);
    } finally {
      setSaving(false);
    }
  };

  const deleteSelected = () => {
    if (selectedId) {
      emitUpdate(objects.filter((o) => o.id !== selectedId));
      setSelectedId(null);
    }
  };

  const duplicateSelected = () => {
    if (!selectedId) return;
    const objToCopy = objects.find((o) => o.id === selectedId);
    if (!objToCopy) return;

    const newObj = {
      ...objToCopy,
      id: uuidv4(),
      x: objToCopy.x + 20,
      y: objToCopy.y + 20,
    };
    
    const newObjs = [...objects, newObj];
    emitUpdate(newObjs);
    setSelectedId(newObj.id);
  };

  const bringToFront = () => {
    if (!selectedId) return;
    const objIndex = objects.findIndex((o) => o.id === selectedId);
    if (objIndex < 0 || objIndex === objects.length - 1) return;
    const newObjs = [...objects];
    const [obj] = newObjs.splice(objIndex, 1);
    newObjs.push(obj);
    emitUpdate(newObjs);
  };

  const sendToBack = () => {
    if (!selectedId) return;
    const objIndex = objects.findIndex((o) => o.id === selectedId);
    if (objIndex <= 0) return;
    const newObjs = [...objects];
    const [obj] = newObjs.splice(objIndex, 1);
    newObjs.unshift(obj);
    emitUpdate(newObjs);
  };

  const bringForward = () => {
    if (!selectedId) return;
    const objIndex = objects.findIndex((o) => o.id === selectedId);
    if (objIndex < 0 || objIndex === objects.length - 1) return;
    const newObjs = [...objects];
    const temp = newObjs[objIndex];
    newObjs[objIndex] = newObjs[objIndex + 1];
    newObjs[objIndex + 1] = temp;
    emitUpdate(newObjs);
  };

  const sendBackward = () => {
    if (!selectedId) return;
    const objIndex = objects.findIndex((o) => o.id === selectedId);
    if (objIndex <= 0) return;
    const newObjs = [...objects];
    const temp = newObjs[objIndex];
    newObjs[objIndex] = newObjs[objIndex - 1];
    newObjs[objIndex - 1] = temp;
    emitUpdate(newObjs);
  };

  // Effect to attach transformer
  useEffect(() => {
    if (selectedId && trRef.current) {
      const node = stageRef.current.findOne(`#${selectedId}`);
      if (node) {
        trRef.current.nodes([node]);
        trRef.current.getLayer().batchDraw();
      }
    }
  }, [selectedId, objects]);

  const onTextDblClick = useCallback((e: any) => {
    const textNode = e.target;
    textNode.hide();
    if (trRef.current) trRef.current.hide();

    const textPosition = textNode.absolutePosition();
    const stageBox = stageRef.current.container().getBoundingClientRect();
    const areaPosition = {
      x: stageBox.left + textPosition.x,
      y: stageBox.top + textPosition.y,
    };

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);

    textarea.value = textNode.text();
    textarea.style.position = "absolute";
    textarea.style.top = areaPosition.y + "px";
    textarea.style.left = areaPosition.x + "px";
    textarea.style.width = textNode.width() - textNode.padding() * 2 + "px";
    textarea.style.height =
      textNode.height() - textNode.padding() * 2 + 5 + "px";
    textarea.style.fontSize = textNode.fontSize() + "px";
    textarea.style.border = "none";
    textarea.style.padding = "0px";
    textarea.style.margin = "0px";
    textarea.style.overflow = "hidden";
    textarea.style.background = "none";
    textarea.style.outline = "none";
    textarea.style.resize = "none";
    textarea.style.lineHeight = textNode.lineHeight();
    textarea.style.fontFamily = textNode.fontFamily();
    textarea.style.transformOrigin = "left top";
    textarea.style.textAlign = textNode.align();
    textarea.style.color = textNode.fill();
    const rotation = textNode.rotation();
    let transform = "";
    if (rotation) {
      transform += `rotateZ(${rotation}deg)`;
    }
    textarea.style.transform = transform;

    textarea.focus();

    textarea.addEventListener("keydown", function (e) {
      if (e.keyCode === 13 && !e.shiftKey) {
        textNode.text(textarea.value);
        removeTextarea();
      }
      if (e.keyCode === 27) {
        removeTextarea();
      }
    });

    textarea.addEventListener("blur", function () {
      textNode.text(textarea.value);
      removeTextarea();
    });

    const removeTextarea = () => {
      textarea.parentNode?.removeChild(textarea);
      window.removeEventListener("click", handleOutsideClick);
      textNode.show();
      if (trRef.current) {
        trRef.current.show();
        trRef.current.forceUpdate();
      }

      emitUpdate(
        objectsRef.current.map((o) =>
          o.id === textNode.id() ? { ...o, text: textNode.text() } : o,
        ),
      );
    };

    const handleOutsideClick = (e: any) => {
      if (e.target !== textarea) {
        textNode.text(textarea.value);
        removeTextarea();
      }
    };

    setTimeout(() => {
      window.addEventListener("click", handleOutsideClick);
    }, 0);
  }, [emitUpdate]);

  const selectedObj = useMemo(
    () => (selectedId ? objects.find((o) => o.id === selectedId) : undefined),
    [objects, selectedId],
  );
  const hasTextObjects = useMemo(
    () => objects.some((o) => o.type === "text"),
    [objects],
  );

  const fitScale = Math.max(
    0.1,
    Math.min(
      Math.max(10, containerSize.width - 40) / logicalSize.width,
      Math.max(10, containerSize.height - 40) / logicalSize.height,
    ),
  );

  const renderScale = zoomLevel === "fit" ? fitScale : zoomLevel;

  const currentStagePos =
    zoomLevel === "fit"
      ? {
          x: (containerSize.width - logicalSize.width * fitScale) / 2,
          y: (containerSize.height - logicalSize.height * fitScale) / 2,
        }
      : stagePos;

  const handleZoom = useCallback(
    (newZoom: number | "fit", center?: { x: number; y: number }) => {
      if (newZoom === "fit") {
        setZoomLevel("fit");
        return;
      }
      const oldScale = zoomLevel === "fit" ? fitScale : zoomLevel;
      const oldPos =
        zoomLevel === "fit"
          ? {
              x: (containerSize.width - logicalSize.width * fitScale) / 2,
              y: (containerSize.height - logicalSize.height * fitScale) / 2,
            }
          : stagePos;

      const zoomCenter = center || {
        x: containerSize.width / 2,
        y: containerSize.height / 2,
      };

      const pointTo = {
        x: (zoomCenter.x - oldPos.x) / oldScale,
        y: (zoomCenter.y - oldPos.y) / oldScale,
      };

      const newPos = {
        x: zoomCenter.x - pointTo.x * newZoom,
        y: zoomCenter.y - pointTo.y * newZoom,
      };

      setStagePos(newPos);
      setZoomLevel(newZoom);
    },
    [zoomLevel, fitScale, containerSize, logicalSize, stagePos],
  );

  const dragBoundFunc = useCallback(
    (pos: any) => {
      if (!isGridEnabled) return pos;
      const SNAP_SIZE = 20;
      return {
        x: Math.round(pos.x / renderScale / SNAP_SIZE) * SNAP_SIZE * renderScale,
        y: Math.round(pos.y / renderScale / SNAP_SIZE) * SNAP_SIZE * renderScale,
      };
    },
    [isGridEnabled, renderScale]
  );

  const exportMemeRef = useRef(exportMeme);
  const handleUndoRef = useRef(handleUndo);
  const handleRedoRef = useRef(handleRedo);
  const saveToFirebaseRef = useRef(saveToFirebase);
  const deleteSelectedRef = useRef(deleteSelected);

  useEffect(() => {
    exportMemeRef.current = exportMeme;
    handleUndoRef.current = handleUndo;
    handleRedoRef.current = handleRedo;
    saveToFirebaseRef.current = saveToFirebase;
    deleteSelectedRef.current = deleteSelected;
  });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }

      const isMac = navigator.platform.toUpperCase().indexOf("MAC") >= 0;
      const cmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;

      if (cmdOrCtrl && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedoRef.current();
        } else {
          handleUndoRef.current();
        }
      } else if (cmdOrCtrl && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedoRef.current();
      } else if (cmdOrCtrl && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveToFirebaseRef.current();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        deleteSelectedRef.current();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <>
      <div className="flex flex-col md:flex-row gap-6 md:h-[calc(100vh-120px)] w-full pb-6 min-w-0 min-h-0">
        {/* Editor Main Canvas */}
        <div
          className="w-full aspect-square md:aspect-auto md:h-full md:flex-[2] min-w-0 min-h-0 bg-zinc-900 border border-white/10 rounded-3xl relative overflow-hidden"
          ref={containerRef}
        >
          {/* Zoom Controls */}
          <div className="absolute top-4 right-4 z-20 flex bg-black/60 rounded-xl backdrop-blur-md overflow-hidden border border-white/10">
            <button
              onClick={() => handleZoom(Math.max(0.1, renderScale - 0.1))}
              className="p-2 text-white hover:bg-white/20 transition-all"
              title="Zoom Out"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleZoom("fit")}
              className={`px-3 text-xs font-bold transition-all border-l border-r border-white/10 ${
                zoomLevel === "fit" ? "text-indigo-400 bg-white/10" : "text-white hover:bg-white/20"
              }`}
              title="Zoom to Fit"
            >
              {zoomLevel === "fit" ? "FIT" : `${Math.round(renderScale * 100)}%`}
            </button>
            <button
              onClick={() => handleZoom(Math.min(5, renderScale + 0.1))}
              className="p-2 text-white hover:bg-white/20 transition-all"
              title="Zoom In"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
          </div>

          <button
            onClick={() =>
              hasUnsavedChanges ? setShowCloseModal(true) : navigate("/")
            }
            className="absolute top-4 left-4 z-20 p-2 bg-black/50 hover:bg-black/80 rounded-full text-white backdrop-blur-md transition-all"
          >
            <X className="w-5 h-5" />
          </button>

          <div className="w-full h-full relative" style={{ touchAction: "none" }}>
            {isBackgroundAnimatedGif && (uploadedImageUrl || template?.url) && (
              <img
                src={uploadedImageUrl || template?.url}
                alt="Background GIF"
                className="absolute pointer-events-none"
                style={{
                  width: logicalSize.width * renderScale,
                  height: logicalSize.height * renderScale,
                  left: currentStagePos.x,
                  top: currentStagePos.y,
                }}
              />
            )}

            <Stage
              width={containerSize.width}
              height={containerSize.height}
              scale={{ x: renderScale, y: renderScale }}
              x={currentStagePos.x}
              y={currentStagePos.y}
              draggable={zoomLevel !== "fit"}
              onDragStart={(e) => {
                if (e.target === e.target.getStage()) {
                  // Stage drag
                }
              }}
              onDragEnd={(e) => {
                if (e.target === e.target.getStage()) {
                  setStagePos({ x: e.target.x(), y: e.target.y() });
                }
              }}
              onWheel={(e) => {
                e.evt.preventDefault();
                const direction = e.evt.deltaY > 0 ? -1 : 1;
                const scaleBy = 1.1;
                let newScale = direction > 0 ? renderScale * scaleBy : renderScale / scaleBy;
                newScale = Math.max(0.1, Math.min(newScale, 5));
                handleZoom(newScale, e.target.getStage()?.getPointerPosition() || undefined);
              }}
              onTouchMove={(e) => {
                const touch1 = e.evt.touches?.[0];
                const touch2 = e.evt.touches?.[1];

                if (touch1 && touch2) {
                  e.evt.preventDefault();
                  const stage = e.target.getStage();
                  if (!stage) return;

                  if (stage.isDragging()) {
                    stage.stopDrag();
                  }

                  const p1 = { x: touch1.clientX, y: touch1.clientY };
                  const p2 = { x: touch2.clientX, y: touch2.clientY };

                  const dist = Math.sqrt(Math.pow(p2.x - p1.x, 2) + Math.pow(p2.y - p1.y, 2));

                  if (!lastDistRef.current) {
                    lastDistRef.current = dist;
                  }

                  const scale = renderScale * (dist / lastDistRef.current);
                  const newScale = Math.max(0.1, Math.min(scale, 5));

                  const rect = containerRef.current?.getBoundingClientRect();
                  if (!rect) return;

                  const center = {
                    x: (p1.x + p2.x) / 2 - rect.left,
                    y: (p1.y + p2.y) / 2 - rect.top,
                  };

                  handleZoom(newScale, center);
                  lastDistRef.current = dist;
                }
              }}
              onTouchEnd={() => {
                lastDistRef.current = 0;
              }}
              onMouseDown={deselect}
              onTouchStart={deselect}
              ref={stageRef}
            >
            <Layer>
              {/* Background */}
              {bgImage || upImage ? (
                <KonvaImage
                  image={bgImage || upImage}
                  name="bg bg-image-node"
                  width={logicalSize.width}
                  height={logicalSize.height}
                  opacity={isBackgroundAnimatedGif && !isExporting ? 0 : 1}
                  listening={false}
                  perfectDrawEnabled={false}
                />
              ) : (
                <Rect
                  width={logicalSize.width}
                  height={logicalSize.height}
                  fill="#ffffff"
                  name="bg bg-image-node"
                  opacity={isBackgroundAnimatedGif && !isExporting ? 0 : 1}
                  listening={false}
                  perfectDrawEnabled={false}
                />
              )}

              {/* Grid Layout rendered in a single canvas Shape for speed */}
              {isGridEnabled && !isExporting && (
                <Shape
                  listening={false}
                  perfectDrawEnabled={false}
                  sceneFunc={(ctx) => {
                    const SNAP_SIZE = 20;
                    const strokeColor = isBackgroundAnimatedGif
                      ? "rgba(255, 255, 255, 0.4)"
                      : "rgba(0, 0, 0, 0.2)";
                    ctx.save();
                    ctx.beginPath();
                    ctx.strokeStyle = strokeColor;
                    ctx.lineWidth = 1 / renderScale;
                    ctx.setLineDash([5, 5]);
                    for (let x = SNAP_SIZE; x < logicalSize.width; x += SNAP_SIZE) {
                      const rx = Math.round(x);
                      ctx.moveTo(rx, 0);
                      ctx.lineTo(rx, logicalSize.height);
                    }
                    for (let y = SNAP_SIZE; y < logicalSize.height; y += SNAP_SIZE) {
                      const ry = Math.round(y);
                      ctx.moveTo(0, ry);
                      ctx.lineTo(logicalSize.width, ry);
                    }
                    ctx.stroke();
                    ctx.restore();
                  }}
                />
              )}

              {/* Draggable Objects */}
              {objects.map((obj) => {
                if (obj.type === "text") {
                  return (
                    <CanvasText
                      key={obj.id}
                      obj={obj}
                      setSelectedId={setSelectedId}
                      handleDragEnd={handleDragEnd}
                      handleTransformEnd={handleTransformEnd}
                      onDblClick={onTextDblClick}
                      dragBoundFunc={dragBoundFunc}
                      isExporting={isExporting}
                    />
                  );
                } else if (obj.type === "image") {
                  return (
                    <CanvasImage
                      key={obj.id}
                      obj={obj}
                      setSelectedId={setSelectedId}
                      handleDragEnd={handleDragEnd}
                      handleTransformEnd={handleTransformEnd}
                      dragBoundFunc={dragBoundFunc}
                    />
                  );
                }
                return null;
              })}

              {/* Transformer Selection */}
              {selectedId && (
                <Transformer
                  ref={trRef}
                  keepRatio={true}
                  boundBoxFunc={(oldBox, newBox) => {
                    if (
                      Math.abs(newBox.width) < 10 ||
                      Math.abs(newBox.height) < 10
                    )
                      return oldBox;
                    return newBox;
                  }}
                  enabledAnchors={[
                    "top-left",
                    "top-right",
                    "bottom-left",
                    "bottom-right",
                  ]}
                />
              )}

              {/* Watermark */}
              {watermark.enabled && watermark.text && (
                <KonvaText
                  text={watermark.text}
                  x={20}
                  y={
                    watermark.position.includes("bottom")
                      ? logicalSize.height - Math.max(14, Math.floor(logicalSize.width * 0.038)) - 16
                      : 16
                  }
                  width={logicalSize.width - 40}
                  align={
                    watermark.position.includes("right") ? "right" : "left"
                  }
                  fontSize={Math.max(14, Math.floor(logicalSize.width * 0.038))}
                  fontFamily="Impact, sans-serif"
                  fill="rgba(255, 255, 255, 0.9)"
                  stroke="rgba(0, 0, 0, 0.85)"
                  strokeWidth={Math.max(1, Math.floor(Math.max(14, Math.floor(logicalSize.width * 0.038)) / 10))}
                  shadowColor="rgba(0, 0, 0, 0.75)"
                  shadowBlur={3}
                  shadowOffsetX={1}
                  shadowOffsetY={1}
                  opacity={watermark.opacity}
                  listening={false}
                  perfectDrawEnabled={false}
                />
              )}
            </Layer>
          </Stage>


          </div>
        </div>

        {/* Sidebar Tooling */}
        <div className="w-full md:w-80 bg-zinc-900 shadow-2xl border border-white/10 rounded-3xl p-5 flex flex-col gap-6 overflow-y-auto">
          <div>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-widest">
                Toolbar
              </h3>
              {templateId && (
                <div className="flex items-center gap-1.5 bg-zinc-950/50 rounded-full px-2 py-1 border border-white/5">
                  <button
                    onClick={(e) => {
                      e.preventDefault();
                      handleVote(templateId, hasUpvoted ? 'clear' : 'up');
                    }}
                    className={`hover:text-indigo-400 transition-colors ${hasUpvoted ? 'text-indigo-500' : 'text-zinc-500'}`}
                  >
                    <ArrowUp className="w-3.5 h-3.5" strokeWidth={hasUpvoted ? 3 : 2} />
                  </button>
                  <span className={`text-[10px] font-bold min-w-[1ch] text-center ${score > 0 ? 'text-indigo-400' : score < 0 ? 'text-rose-400' : 'text-zinc-400'}`}>
                    {score}
                  </span>
                  <button
                    onClick={(e) => {
                      e.preventDefault();
                      handleVote(templateId, hasDownvoted ? 'clear' : 'down');
                    }}
                    className={`hover:text-rose-400 transition-colors ${hasDownvoted ? 'text-rose-500' : 'text-zinc-500'}`}
                  >
                    <ArrowDown className="w-3.5 h-3.5" strokeWidth={hasDownvoted ? 3 : 2} />
                  </button>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-3">
              {/* Primary Template-Aware Gemini Caption Generator */}
              <div className="p-3.5 bg-indigo-500/10 border border-indigo-500/30 rounded-2xl space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-indigo-300 uppercase tracking-wider flex items-center gap-1.5">
                    <Wand2 className="w-3.5 h-3.5 text-indigo-400" />
                    AI Caption Writer
                  </span>
                  {captionSuggestions.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleGenerateMemeCaptions(true)}
                      disabled={suggestingCaptions}
                      className="flex items-center gap-1 text-[11px] font-semibold text-indigo-300 hover:text-white transition-colors disabled:opacity-50"
                      title="Generate fresh caption ideas"
                    >
                      <RefreshCw className={`w-3 h-3 ${suggestingCaptions ? "animate-spin" : ""}`} />
                      New Ideas
                    </button>
                  )}
                </div>

                <input
                  type="text"
                  value={captionTopic}
                  onChange={(e) => setCaptionTopic(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleGenerateMemeCaptions(false);
                    }
                  }}
                  placeholder="Optional topic (e.g. Friday deploys)..."
                  className="w-full bg-zinc-950/80 border border-white/10 rounded-lg px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-indigo-500/60"
                />

                <button
                  type="button"
                  onClick={() => void handleGenerateMemeCaptions(captionSuggestions.length > 0)}
                  disabled={suggestingCaptions}
                  className="flex items-center justify-center gap-2 w-full py-2.5 px-4 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold text-xs uppercase tracking-wider transition-all shadow-lg shadow-indigo-500/20 disabled:opacity-50"
                >
                  {suggestingCaptions ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      <span>Writing Captions...</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4 text-amber-300" />
                      <span>Generate Meme</span>
                    </>
                  )}
                </button>

                {captionError && (
                  <p className="text-[11px] text-rose-300 bg-rose-950/60 border border-rose-500/30 rounded-lg px-2.5 py-2 leading-snug">
                    {captionError}
                  </p>
                )}

                {captionSuggestions.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {captionObservation && (
                      <p className="text-[11px] text-zinc-400 leading-snug px-0.5">
                        {captionObservation}
                      </p>
                    )}
                    <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                      {captionSuggestions.map((s, idx) => {
                        const isActive = activeSuggestionIdx === idx;
                        return (
                          <button
                            key={`${s.angle}-${idx}`}
                            type="button"
                            onClick={() => applyCaptionSuggestion(s, idx)}
                            className={`w-full text-left p-2.5 rounded-xl border transition-all ${
                              isActive
                                ? "bg-indigo-600/25 border-indigo-400/60 text-white"
                                : "bg-zinc-950/70 border-white/10 hover:border-indigo-400/40 text-zinc-200"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 mb-1">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                                {s.angle}
                              </span>
                              <span className="text-[10px] font-semibold text-zinc-400">
                                {isActive ? "Applied" : "Use"}
                              </span>
                            </div>
                            {s.topText && (
                              <p className="text-xs font-semibold leading-snug">
                                {s.topText}
                              </p>
                            )}
                            {s.bottomText && (
                              <p className="text-xs text-zinc-300 leading-snug mt-0.5">
                                {s.bottomText}
                              </p>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="mb-2">
                <AIMemeChatInput
                  onGenerateMeme={handleAIGenerateMeme}
                  generatingAI={generatingAI}
                />
              </div>

              <div className="grid grid-cols-2 gap-2 mb-2 bg-zinc-800/50 p-2 rounded-xl border border-white/5">
                <div>
                  <label className="text-[10px] text-zinc-400 uppercase mb-1 pl-1 block">
                    Size W
                  </label>
                  <input
                    type="number"
                    value={logicalSize.width}
                    onChange={(e) => {
                      setLogicalSize((prev) => ({
                        ...prev,
                        width: Number(e.target.value) || 100,
                      }));
                      markDirty();
                    }}
                    className="w-full bg-zinc-950 border border-white/10 rounded-lg p-2 text-sm text-white appearance-none"
                  />
                </div>
                <div>
                  <label className="text-[10px] text-zinc-400 uppercase mb-1 pl-1 block">
                    Size H
                  </label>
                  <input
                    type="number"
                    value={logicalSize.height}
                    onChange={(e) => {
                      setLogicalSize((prev) => ({
                        ...prev,
                        height: Number(e.target.value) || 100,
                      }));
                      markDirty();
                    }}
                    className="w-full bg-zinc-950 border border-white/10 rounded-lg p-2 text-sm text-white appearance-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="flex gap-2 w-full col-span-2">
                  <button
                    onClick={handleUndo}
                    disabled={historyStepRef.current <= 0}
                    className="flex-1 flex items-center justify-center py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-xl font-bold transition-all border border-white/5 disabled:opacity-50 disabled:cursor-not-allowed"
                    title="Undo"
                  >
                    <Undo className="w-4 h-4" />
                  </button>
                  <button
                    onClick={handleRedo}
                    disabled={historyStepRef.current >= history.length - 1 || history.length === 0}
                    className="flex-1 flex items-center justify-center py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-xl font-bold transition-all border border-white/5 disabled:opacity-50 disabled:cursor-not-allowed"
                    title="Redo"
                  >
                    <Redo className="w-4 h-4" />
                  </button>
                </div>
                <button
                  onClick={addText}
                  className="flex items-center gap-2 justify-center w-full py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-xl font-bold transition-all border border-white/5"
                >
                  <Type className="w-4 h-4" /> Text
                </button>
                <button
                  onClick={() => setIsGridEnabled(!isGridEnabled)}
                  className={`flex items-center gap-2 justify-center w-full py-3 rounded-xl font-bold transition-all border border-white/5 ${
                    isGridEnabled ? "bg-indigo-600/30 text-indigo-400" : "bg-zinc-800 hover:bg-zinc-700 text-zinc-100"
                  }`}
                >
                  <Grid3X3 className="w-4 h-4" /> Grid
                </button>
              </div>

              <div className="pt-1 space-y-1.5">
                <FontPickerDropdown
                  id="sidebar-google-font-picker"
                  label="Text Font"
                  helperText={
                    selectedObj?.type === "text"
                      ? "Applies to selected text"
                      : "Default for new text"
                  }
                  value={
                    (selectedObj?.type === "text"
                      ? selectedObj?.fontFamily
                      : activeFont) || activeFont
                  }
                  onChange={handleSelectFont}
                />
                {hasTextObjects && (
                  <button
                    type="button"
                    onClick={() => {
                      const currentFont =
                        (selectedObj?.type === "text"
                          ? selectedObj?.fontFamily
                          : activeFont) || activeFont;
                      handleApplyFontToAllText(currentFont);
                    }}
                    className="text-[11px] font-medium text-indigo-400 hover:text-indigo-300 transition-colors pl-0.5"
                  >
                    Apply to all text layers
                  </button>
                )}
              </div>

              <label className="flex items-center gap-2 justify-center w-full py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-xl font-bold cursor-pointer transition-all border border-white/5">
                <ImageIcon className="w-4 h-4" /> Add Image
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={addImage}
                />
              </label>

              <label className="flex sm:hidden items-center gap-2 justify-center w-full py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-xl font-bold cursor-pointer transition-all border border-white/5">
                <Camera className="w-4 h-4" /> Take Photo
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={addImage}
                />
              </label>

              <label className="flex items-center gap-2 justify-center w-full py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-xl font-bold cursor-pointer transition-all border border-white/5">
                <ImagePlus className="w-4 h-4" /> Change Background
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={handleImageUpload}
                />
              </label>

              <div className="flex flex-col gap-4 pt-2 pb-2">
                <div>
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-widest pl-1 block mb-2">
                    AI Background
                  </label>
                  <AIPromptInput
                    onGenerate={handleAIGenerateBackground}
                    generatingAI={generatingAI}
                  />
                </div>
              </div>

              <button
                onClick={deleteSelected}
                disabled={!selectedId}
                className="flex items-center gap-2 justify-center w-full py-3 bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded-xl font-bold transition-all disabled:opacity-50 disabled:cursor-not-allowed border border-red-500/20"
              >
                <Trash2 className="w-4 h-4" /> Delete Selected
              </button>
            </div>
          </div>

          {selectedId && (
            <div className="border-t border-white/5 pt-6">
              <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-widest mb-4">
                Object Layering
              </h3>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={bringToFront}
                  className="flex items-center gap-2 justify-center py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-lg text-[10px] uppercase tracking-wider font-bold transition-all border border-white/5"
                >
                  <ArrowUpToLine className="w-3 h-3" /> Front
                </button>
                <button
                  onClick={bringForward}
                  className="flex items-center gap-2 justify-center py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-lg text-[10px] uppercase tracking-wider font-bold transition-all border border-white/5"
                >
                  <ArrowUp className="w-3 h-3" /> Forward
                </button>
                <button
                  onClick={sendBackward}
                  className="flex items-center gap-2 justify-center py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-lg text-[10px] uppercase tracking-wider font-bold transition-all border border-white/5"
                >
                  <ArrowDown className="w-3 h-3" /> Backward
                </button>
                <button
                  onClick={sendToBack}
                  className="flex items-center gap-2 justify-center py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-lg text-[10px] uppercase tracking-wider font-bold transition-all border border-white/5"
                >
                  <ArrowDownToLine className="w-3 h-3" /> Back
                </button>
                <button
                  onClick={duplicateSelected}
                  className="flex items-center gap-2 justify-center py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 rounded-lg text-[10px] uppercase tracking-wider font-bold transition-all border border-white/5 col-span-2"
                >
                  <Copy className="w-3 h-3" /> Duplicate
                </button>
              </div>
            </div>
          )}

          {selectedObj?.type === "text" && (
              <div className="border-t border-white/5 pt-6">
                <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-widest mb-4">
                  Text Customization
                </h3>
                <div className="space-y-4">
                  <div>
                    <FontPickerDropdown
                      id="layer-google-font-picker"
                      label="Font Family"
                      value={selectedObj.fontFamily || activeFont}
                      onChange={handleSelectFont}
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-zinc-400 uppercase flex justify-between mb-2">
                      <span>Font Size</span>
                      <span>
                        {Math.round(selectedObj.fontSize || 40)}
                        px
                      </span>
                    </label>
                    <input
                      type="range"
                      min="10"
                      max="300"
                      value={Math.round(selectedObj.fontSize || 40)}
                      onChange={(e) => {
                        const newObjs = objects.map((o) =>
                          o.id === selectedId
                            ? { ...o, fontSize: Number(e.target.value) }
                            : o,
                        );
                        emitUpdate(newObjs, true, true);
                      }}
                      onPointerUp={() => emitUpdate(objects)}
                      className="w-full accent-indigo-500 bg-zinc-950 border border-white/10 rounded-lg appearance-none h-2 cursor-pointer"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    {(() => {
                      const presets = ["#ffffff", "#000000", "#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#94a3b8"];
                      return (
                        <>
                          <div>
                            <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                              Fill
                            </label>
                            <div className="flex flex-col gap-2">
                              <div className="flex items-center gap-2 bg-zinc-950 border border-white/10 rounded-lg p-1">
                                <input
                                  type="color"
                                  value={selectedObj.fill || "#ffffff"}
                                  onChange={(e) => {
                                    const newObjs = objects.map((o) =>
                                      o.id === selectedId
                                        ? { ...o, fill: e.target.value }
                                        : o,
                                    );
                                    emitUpdate(newObjs, true, true);
                                  }}
                                  onBlur={() => emitUpdate(objects)}
                                  className="w-6 h-6 rounded shrink-0 cursor-pointer p-0 border-0 bg-transparent"
                                />
                                <span className="text-xs text-zinc-400 font-mono uppercase truncate">
                                  {selectedObj.fill || "#ffffff"}
                                </span>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {presets.map((c) => (
                                  <button
                                    key={c}
                                    onClick={() => {
                                      const newObjs = objects.map((o) =>
                                        o.id === selectedId ? { ...o, fill: c } : o
                                      );
                                      emitUpdate(newObjs);
                                    }}
                                    className="w-4 h-4 rounded-full border border-white/20 shadow-sm cursor-pointer hover:scale-125 transition-transform"
                                    style={{ backgroundColor: c }}
                                  />
                                ))}
                              </div>
                            </div>
                          </div>
                          <div>
                            <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                              Stroke
                            </label>
                            <div className="flex flex-col gap-2">
                              <div className="flex items-center gap-2 bg-zinc-950 border border-white/10 rounded-lg p-1">
                                <input
                                  type="color"
                                  value={selectedObj.stroke || "#000000"}
                                  onChange={(e) => {
                                    const newObjs = objects.map((o) =>
                                      o.id === selectedId
                                        ? { ...o, stroke: e.target.value }
                                        : o,
                                    );
                                    emitUpdate(newObjs, true, true);
                                  }}
                                  onBlur={() => emitUpdate(objects)}
                                  className="w-6 h-6 rounded shrink-0 cursor-pointer p-0 border-0 bg-transparent"
                                />
                                <span className="text-xs text-zinc-400 font-mono uppercase truncate">
                                  {selectedObj.stroke || "#000000"}
                                </span>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {presets.map((c) => (
                                  <button
                                    key={c}
                                    onClick={() => {
                                      const newObjs = objects.map((o) =>
                                        o.id === selectedId ? { ...o, stroke: c } : o
                                      );
                                      emitUpdate(newObjs);
                                    }}
                                    className="w-4 h-4 rounded-full border border-white/20 shadow-sm cursor-pointer hover:scale-125 transition-transform"
                                    style={{ backgroundColor: c }}
                                  />
                                ))}
                              </div>
                            </div>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                  <div>
                    <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                      Stroke Width:{" "}
                      {selectedObj.strokeWidth ?? 2}
                    </label>
                    <input
                      type="range"
                      min="0"
                      max="10"
                      value={selectedObj.strokeWidth ?? 2}
                      onChange={(e) => {
                        const newObjs = objects.map((o) =>
                          o.id === selectedId
                            ? { ...o, strokeWidth: parseInt(e.target.value) }
                            : o,
                        );
                        emitUpdate(newObjs, true, true);
                      }}
                      onPointerUp={() => emitUpdate(objects)}
                      className="w-full accent-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                      Stroke Dash:{" "}
                      {selectedObj.dash?.[0] ?? 0}
                    </label>
                    <input
                      type="range"
                      min="0"
                      max="50"
                      value={selectedObj.dash?.[0] ?? 0}
                      onChange={(e) => {
                        const val = parseInt(e.target.value);
                        const dash = val === 0 ? undefined : [val, val];
                        const newObjs = objects.map((o) =>
                          o.id === selectedId ? { ...o, dash } : o,
                        );
                        emitUpdate(newObjs, true, true);
                      }}
                      onPointerUp={() => emitUpdate(objects)}
                      className="w-full accent-indigo-500"
                    />
                  </div>
                  <div className="flex items-center gap-3 bg-zinc-950/50 border border-white/5 rounded-lg p-3">
                    <input
                      type="checkbox"
                      id="text-shadow-toggle"
                      checked={selectedObj.shadowEnabled ?? false}
                      onChange={(e) => {
                        const enabled = e.target.checked;
                        const newObjs = objects.map((o) =>
                          o.id === selectedId ? { ...o, shadowEnabled: enabled } : o
                        );
                        emitUpdate(newObjs);
                      }}
                      className="w-4 h-4 rounded border-white/20 bg-zinc-900 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-zinc-950 cursor-pointer"
                    />
                    <label htmlFor="text-shadow-toggle" className="text-xs text-zinc-300 font-bold uppercase tracking-wider cursor-pointer">
                      Enable Text Shadow
                    </label>
                  </div>
                  {selectedObj.shadowEnabled && (
                    <div>
                      <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                        Shadow Color
                      </label>
                      <div className="flex items-center gap-2 bg-zinc-950 border border-white/10 rounded-lg p-1">
                        <input
                          type="color"
                          value={selectedObj.shadowColor || "#000000"}
                          onChange={(e) => {
                            const newObjs = objects.map((o) =>
                              o.id === selectedId
                                ? { ...o, shadowColor: e.target.value }
                                : o,
                            );
                            emitUpdate(newObjs, true, true);
                          }}
                          onBlur={() => emitUpdate(objects)}
                          className="w-6 h-6 rounded shrink-0 cursor-pointer p-0 border-0 bg-transparent"
                        />
                        <span className="text-xs text-zinc-400 font-mono uppercase truncate">
                          {selectedObj.shadowColor || "#000000"}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

          {selectedObj?.type === "image" && (
              <div className="border-t border-white/5 pt-6">
                <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-widest mb-4">
                  Image Customization
                </h3>
                <div className="space-y-4">
                  <div>
                    <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                      Filter Effect
                    </label>
                    <select
                      value={selectedObj.filter || "none"}
                      onChange={(e) => {
                        const val = e.target.value as any;
                        const newObjs = objects.map((o) =>
                          o.id === selectedId ? { ...o, filter: val } : o,
                        );
                        emitUpdate(newObjs);
                      }}
                      className="w-full bg-zinc-950 border border-white/10 rounded-lg p-2 text-sm text-white appearance-none"
                    >
                      <option value="none">None</option>
                      <option value="grayscale">Grayscale</option>
                      <option value="sepia">Sepia</option>
                      <option value="invert">Invert</option>
                    </select>
                  </div>
                </div>
                <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-widest mt-6 mb-4">
                  Image Export Options
                </h3>
                <div className="space-y-4">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                        Format
                      </label>
                      <select
                        value={exportFormat}
                        onChange={(e) => setExportFormat(e.target.value as any)}
                        className="w-full bg-zinc-950 border border-white/10 rounded-lg p-2 text-sm text-white appearance-none"
                      >
                        <option value="image/png">PNG</option>
                        <option value="image/jpeg">JPG</option>
                        <option value="image/webp">WebP</option>
                        {isBackgroundAnimatedGif && (
                          <option value="image/gif">GIF (Animated)</option>
                        )}
                      </select>
                    </div>
                    <div>
                      <label className="text-[10px] text-zinc-400 uppercase mb-2 block">
                        Scale
                      </label>
                      <select
                        value={exportScale}
                        onChange={(e) => setExportScale(Number(e.target.value))}
                        className="w-full bg-zinc-950 border border-white/10 rounded-lg p-2 text-sm text-white appearance-none"
                      >
                        <option value={1}>1x</option>
                        <option value={2}>2x</option>
                        <option value={3}>3x</option>
                      </select>
                    </div>
                  </div>
                  <button
                    onClick={exportSelectedImage}
                    className="flex items-center gap-2 justify-center w-full py-2 bg-indigo-600/20 hover:bg-indigo-600/40 text-indigo-400 rounded-lg text-xs font-bold transition-all border border-indigo-500/20"
                  >
                    <Download className="w-3 h-3" /> Export Selected Image
                  </button>
                </div>
              </div>
            )}

          <div className="border-t border-white/5 pt-6">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-widest flex items-center gap-1.5">
                <Stamp className="w-3.5 h-3.5 text-indigo-400" />
                Watermark
              </h3>
              <button
                type="button"
                role="switch"
                aria-checked={watermark.enabled}
                onClick={() => {
                  setWatermark((p) => ({
                    ...p,
                    enabled: !p.enabled,
                    text: p.text || "MemeForge",
                  }));
                  markDirty();
                }}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                  watermark.enabled ? "bg-indigo-600" : "bg-zinc-800"
                }`}
                title={watermark.enabled ? "Disable watermark" : "Enable watermark"}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                    watermark.enabled ? "translate-x-4" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            <div className="space-y-3">
              <div className="p-2.5 bg-zinc-950/60 border border-white/5 rounded-xl flex items-center justify-between text-xs">
                <span className="text-zinc-300 font-medium">'MemeForge' Stamp</span>
                <span className={`text-[10px] px-2 py-0.5 rounded-full font-mono font-bold ${
                  watermark.enabled 
                    ? "bg-indigo-500/20 text-indigo-300 border border-indigo-500/30" 
                    : "bg-zinc-800 text-zinc-500"
                }`}>
                  {watermark.enabled ? "ACTIVE ON EXPORT" : "OFF"}
                </span>
              </div>

              {watermark.enabled && (
                <div className="space-y-3 pt-1">
                  <div>
                    <label className="text-[10px] text-zinc-400 flex justify-between mb-1 pl-1">
                      <span>Watermark Text</span>
                    </label>
                    <input
                      type="text"
                      value={watermark.text}
                      onChange={(e) => {
                        setWatermark((p) => ({ ...p, text: e.target.value }));
                        markDirty();
                      }}
                      className="w-full bg-zinc-950 border border-white/10 rounded-lg p-2 text-sm text-white"
                      placeholder="e.g. MemeForge"
                    />
                    <div className="flex gap-1.5 mt-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setWatermark((p) => ({ ...p, text: "MemeForge" }));
                          markDirty();
                        }}
                        className={`text-[10px] px-2 py-1 rounded-md border transition-all ${
                          watermark.text === "MemeForge"
                            ? "bg-indigo-600/30 text-indigo-300 border-indigo-500/40"
                            : "bg-zinc-950/80 text-zinc-400 border-white/5 hover:border-white/20"
                        }`}
                      >
                        MemeForge
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setWatermark((p) => ({ ...p, text: "Created with MemeForge" }));
                          markDirty();
                        }}
                        className={`text-[10px] px-2 py-1 rounded-md border transition-all ${
                          watermark.text === "Created with MemeForge"
                            ? "bg-indigo-600/30 text-indigo-300 border-indigo-500/40"
                            : "bg-zinc-950/80 text-zinc-400 border-white/5 hover:border-white/20"
                        }`}
                      >
                        Created with MemeForge
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] text-zinc-400 mb-1 pl-1 block">
                        Position
                      </label>
                      <select
                        value={watermark.position}
                        onChange={(e) => {
                          setWatermark((p) => ({
                            ...p,
                            position: e.target.value as any,
                          }));
                          markDirty();
                        }}
                        className="w-full bg-zinc-950 border border-white/10 rounded-lg p-2 text-sm text-white appearance-none"
                      >
                        <option value="bottom-right">Bottom Right</option>
                        <option value="bottom-left">Bottom Left</option>
                        <option value="top-right">Top Right</option>
                        <option value="top-left">Top Left</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-[10px] text-zinc-400 flex justify-between mb-1 pl-1">
                        <span>Opacity</span>
                        <span>{Math.round(watermark.opacity * 100)}%</span>
                      </label>
                      <input
                        type="range"
                        min="0.1"
                        max="1"
                        step="0.05"
                        value={watermark.opacity}
                        onChange={(e) => {
                          setWatermark((p) => ({
                            ...p,
                            opacity: parseFloat(e.target.value),
                          }));
                          markDirty();
                        }}
                        className="w-full h-2 mt-2 accent-indigo-500 bg-zinc-950 border border-white/10 rounded-lg appearance-none cursor-pointer"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex-1 border-t border-white/5 pt-6 flex flex-col">
            <h3 className="text-xs font-bold text-zinc-500 uppercase tracking-widest mb-4">
              Export & Sync
            </h3>
            <div className="flex flex-col gap-3">
              {/* Quick Watermark Toggle before download */}
              <div className="p-3 bg-zinc-950/90 border border-white/10 rounded-xl flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <div
                    className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors ${
                      watermark.enabled
                        ? "bg-indigo-500/20 text-indigo-400 border border-indigo-500/30"
                        : "bg-zinc-800 text-zinc-500 border border-white/5"
                    }`}
                  >
                    <Stamp className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="text-xs font-semibold text-white flex items-center gap-1.5">
                      <span>'MemeForge' Watermark</span>
                      {watermark.enabled && (
                        <span className="text-[9px] bg-indigo-500/20 text-indigo-300 px-1 py-0.2 rounded font-mono">
                          ON
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] text-zinc-400">
                      {watermark.enabled ? "Included on export" : "Off for clean export"}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={watermark.enabled}
                  onClick={() => {
                    setWatermark((p) => ({
                      ...p,
                      enabled: !p.enabled,
                      text: p.text || "MemeForge",
                    }));
                    markDirty();
                  }}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                    watermark.enabled ? "bg-indigo-600" : "bg-zinc-700"
                  }`}
                  title={watermark.enabled ? "Disable watermark" : "Enable watermark"}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                      watermark.enabled ? "translate-x-4" : "translate-x-0"
                    }`}
                  />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <button
                  onClick={saveToFirebase}
                  disabled={saving || !hasUnsavedChanges}
                  className="flex items-center gap-2 justify-center w-full py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold transition-all shadow-[0_0_15px_rgba(99,102,241,0.3)] text-xs disabled:opacity-50"
                >
                  <Save className="w-4 h-4" />{" "}
                  {saving ? "Saving..." : "Save Now"}
                </button>
                <button
                  onClick={saveAsTemplateToFirebase}
                  disabled={saving}
                  className="flex items-center gap-2 justify-center w-full py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-xl font-bold transition-all border border-white/5 text-xs"
                >
                  <ImagePlus className="w-4 h-4" />
                  Template
                </button>
              </div>

              <div className="flex flex-col gap-2">
                <button
                  onClick={() => exportMeme("image/png")}
                  disabled={isExporting}
                  className="flex items-center gap-2 justify-center w-full py-3 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl font-bold transition-all shadow-lg disabled:opacity-50"
                >
                  {isExporting ? (
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  ) : (
                    <Download className="w-4 h-4" />
                  )}
                  {isExporting ? "Processing..." : "Download PNG"}
                </button>
                <button
                  onClick={() => setShowExportModal(true)}
                  className="flex items-center gap-2 justify-center w-full py-3 bg-zinc-100 hover:bg-white text-zinc-900 rounded-xl font-bold transition-all shadow-lg"
                >
                  <Download className="w-4 h-4" /> Export Configuration
                </button>
                <button
                  onClick={submitMemeToDatabase}
                  disabled={saving}
                  className="flex items-center gap-2 justify-center w-full py-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-xl font-bold transition-all border border-white/5 disabled:opacity-50"
                >
                  <CloudUpload className="w-4 h-4" /> Submit to Database
                </button>
                <button
                  type="button"
                  onClick={() => setShowShareModal(true)}
                  disabled={isExporting}
                  className="flex items-center gap-2 justify-center w-full py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold transition-all shadow-lg disabled:opacity-50"
                >
                  <Share2 className="w-4 h-4" /> Share & Social
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={handleQuickCopyImage}
                  disabled={isExporting || quickCopyingImage}
                  className="flex items-center justify-center gap-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-xl py-2.5 px-3 text-xs font-semibold transition-colors border border-white/10 whitespace-nowrap disabled:opacity-50"
                >
                  <Copy className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                  <span>{quickCopyingImage ? "Copying..." : "Copy Image"}</span>
                </button>
                <button
                  type="button"
                  onClick={handleQuickCopyShareLink}
                  className="flex items-center justify-center gap-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-xl py-2.5 px-3 text-xs font-semibold transition-colors border border-white/10 whitespace-nowrap"
                >
                  {quickCopiedLink ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  ) : (
                    <Link2 className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                  )}
                  <span>{quickCopiedLink ? "Copied!" : "Copy Link"}</span>
                </button>
              </div>

              <button
                type="button"
                onClick={async () => {
                  const ok = await copyTextWithFallback(window.location.href);
                  if (ok) toast.success("Collab link copied!");
                }}
                className="flex items-center gap-2 justify-center w-full py-3 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 rounded-xl font-bold transition-all border border-emerald-500/20 mt-1"
              >
                <Users className="w-4 h-4" /> Invite Collaborator
              </button>
            </div>

            <div className="mt-auto pt-6 pb-2">
              <p className="text-[10px] text-zinc-600 font-mono text-center uppercase tracking-widest hidden md:block">
                Room: {roomId?.substring(0, 8)}
              </p>
            </div>
          </div>
        </div>
      </div>

      <CloseModal
        show={showCloseModal}
        onClose={() => setShowCloseModal(false)}
        onSaveToCloud={saveToFirebase}
        user={user}
      />

      <ExportModal
        show={showExportModal}
        onClose={() => setShowExportModal(false)}
        exportFormat={exportFormat}
        setExportFormat={setExportFormat}
        exportScale={exportScale}
        setExportScale={setExportScale}
        exportQuality={exportQuality}
        setExportQuality={setExportQuality}
        isBackgroundAnimatedGif={isBackgroundAnimatedGif}
        exportMeme={exportMeme}
        watermark={watermark}
        setWatermark={setWatermark}
      />

      <ShareModal
        show={showShareModal}
        onClose={() => setShowShareModal(false)}
        roomId={roomId}
        templateName={template?.name}
        templateUrl={template?.url || uploadedImageUrl || null}
        objects={objects}
        watermark={watermark}
        onRenderSnapshot={renderMemeSnapshot}
        onPublishCloudLink={publishMemeForShare}
        canPublishToCloud={Boolean(user && db && db.app.options.projectId !== "MOCK")}
        onShareRecorded={() => {
          if (roomId) {
            recordMetricEvent(roomId, template?.name || "Meme", "share");
          }
        }}
      />
    </>
  );
}
