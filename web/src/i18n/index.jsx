// Lightweight zero-dependency i18n.
// - Keys are semantic English identifiers (e.g. "common.save"); both
//   dictionaries are keyed by the same identifiers.
// - zh-CN and en each have their own lookup table (ZH/EN); a key missing
//   from the active table falls back to the key itself.
// - The selected lang persists inside the existing `app` JSON blob
//   (the same localStorage mechanism the theme setting uses).

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import ZH from "./zh.json";
import EN from "./en.json";

const TABLES = { "zh-CN": ZH, en: EN };

const APP_STATE_KEY = "app";

function readAppState() {
  try {
    const raw = localStorage.getItem(APP_STATE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readLang() {
  const lang = readAppState().lang;
  return lang === "en" ? "en" : "zh-CN";
}

const I18nContext = createContext(null);

export function I18nProvider({ children }) {
  const [lang, setLang] = useState(() => readLang());

  // Keep document-level attributes in sync (none today; reserved for RTL etc.)
  useEffect(() => {
    document.documentElement.setAttribute("data-lang", lang);
  }, [lang]);

  const changeLang = useCallback((next) => {
    const normalized = next === "en" ? "en" : "zh-CN";
    setLang(normalized);
    try {
      const state = readAppState();
      state.lang = normalized;
      localStorage.setItem(APP_STATE_KEY, JSON.stringify(state));
    } catch {
      // ignore storage errors
    }
  }, []);

  // t(key, vars) interpolates {var} placeholders. The key is resolved against
  // the dictionary of the active lang; a missing entry falls back to the key
  // itself. Vars may hold React elements (e.g. a highlighted <strong> project
  // name) — in that case an array is returned so the parts keep their
  // identity; when every var is a string the result is joined back into a
  // single string.
  const t = useCallback(
    (key, vars) => {
      if (key == null) return key;
      const src = TABLES[lang]?.[key] ?? key;
      if (!vars) return src;
      const parts = src.split(/\{(\w+)\}/g);
      const out = parts.map((part, i) => {
        if (i % 2 === 1 && Object.prototype.hasOwnProperty.call(vars, part)) {
          return vars[part];
        }
        return part;
      });
      if (out.length === 1) return out[0];
      // Numeric vars arrive here as numbers (e.g. added.length); join any
      // non-element values (string/number/boolean) into a single string so
      // DOM sinks like textContent don't stringify the array with commas.
      return out.every((x) => ["string", "number", "boolean"].includes(typeof x))
        ? out.join("")
        : out;
    },
    [lang]
  );

  const value = useMemo(
    () => ({ lang, changeLang, t }),
    [lang, changeLang, t]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within an I18nProvider");
  }
  return ctx;
}