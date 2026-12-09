/** 大窗口的索引检索：180ms 防抖 + 只接受最后一次请求的响应。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { readableError, searchFiles, type SearchHit } from '../lib/api';

export interface FileSearchState {
  query: string;
  setQuery: (query: string) => void;
  clear: () => void;
  results: SearchHit[];
  searching: boolean;
  error: string | null;
}

const DEBOUNCE_MS = 180;

export function useFileSearch(): FileSearchState {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === '') {
      sequence.current += 1;
      setResults([]);
      setSearching(false);
      setError(null);
      return;
    }

    const request = sequence.current + 1;
    sequence.current = request;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const hits = await searchFiles(trimmed, 50);
          if (sequence.current !== request) return;
          setResults(hits);
          setError(null);
        } catch (searchError) {
          if (sequence.current !== request) return;
          setResults([]);
          setError(readableError(searchError));
        } finally {
          if (sequence.current === request) setSearching(false);
        }
      })();
    }, DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [query]);

  const clear = useCallback(() => setQuery(''), []);

  return { query, setQuery, clear, results, searching, error };
}
