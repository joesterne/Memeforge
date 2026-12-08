import { FormEvent } from "react";
import { Loader2, Search, Sparkles, X } from "lucide-react";

export type SearchMode = "keyword" | "agent";

interface SearchBarProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  mode?: SearchMode;
  onModeChange?: (mode: SearchMode) => void;
  onSubmit?: () => void;
  loading?: boolean;
}

export default function SearchBar({
  value,
  onChange,
  placeholder = "Search...",
  className = "max-w-lg mx-auto mt-6",
  mode = "keyword",
  onModeChange,
  onSubmit,
  loading = false,
}: SearchBarProps) {
  const isAgent = mode === "agent";

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit?.();
  };

  return (
    <form
      onSubmit={handleFormSubmit}
      className={`relative group flex items-center bg-white dark:bg-zinc-950 border ${
        isAgent
          ? "border-indigo-500/40 ring-4 ring-indigo-500/10"
          : "border-zinc-200 dark:border-white/10 focus-within:border-indigo-500/50 focus-within:ring-4 focus-within:ring-indigo-500/10 dark:focus-within:ring-indigo-500/20"
      } rounded-full pl-3.5 pr-1.5 py-1.5 transition-all shadow-sm ${className}`}
    >
      {isAgent ? (
        <Sparkles className="text-indigo-500 dark:text-indigo-400 w-4 h-4 shrink-0 mr-2" />
      ) : (
        <Search className="text-zinc-400 dark:text-zinc-500 w-4 h-4 shrink-0 mr-2 transition-colors group-focus-within:text-indigo-500 dark:group-focus-within:text-indigo-400" />
      )}

      <input
        type="text"
        placeholder={
          isAgent
            ? "Describe a vibe or scenario (e.g. debugging code at 3am)..."
            : placeholder
        }
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={isAgent ? "AI Agent meme search" : "Search meme templates"}
        className="flex-1 min-w-0 bg-transparent py-1.5 text-sm focus:outline-none text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-500"
      />

      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          className="p-1.5 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded-full"
          aria-label="Clear search"
        >
          <X className="w-4 h-4" />
        </button>
      )}

      {onModeChange && (
        <div
          role="group"
          aria-label="Search mode"
          className="flex items-center bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-white/10 rounded-full p-0.5 ml-1.5 shrink-0"
        >
          <button
            type="button"
            onClick={() => onModeChange("keyword")}
            aria-pressed={!isAgent}
            className={`px-2.5 py-1 rounded-full text-xs font-semibold transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
              !isAgent
                ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-sm"
                : "text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
            }`}
          >
            Keyword
          </button>
          <button
            type="button"
            onClick={() => onModeChange("agent")}
            aria-pressed={isAgent}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
              isAgent
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
            }`}
          >
            <Sparkles className="w-3 h-3" />
            AI Agent
          </button>
        </div>
      )}

      {isAgent && (
        <button
          type="submit"
          disabled={loading || !value.trim()}
          className="ml-1.5 flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-full text-xs font-bold transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          {loading ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>Searching</span>
            </>
          ) : (
            <span>Ask Agent</span>
          )}
        </button>
      )}
    </form>
  );
}
