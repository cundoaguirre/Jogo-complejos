import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Loader2, Search, X } from 'lucide-react';
import { normalizeGeoSearchText } from '../../lib/geoCatalog';

export interface GeoSelectOption {
  value: string;
  label: string;
  secondaryLabel?: string;
}

interface GeoSearchSelectProps {
  id: string;
  label: string;
  value: string;
  options: readonly GeoSelectOption[];
  disabled?: boolean;
  loading?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  allowCustomValue?: boolean;
  customValueHelperLabel?: string;
  error?: string | null;
  testId?: string;
  onSelect: (option: GeoSelectOption) => void;
  onCustomValue?: (customValue: string) => void;
  onOpen?: () => void;
}

const MAX_RENDERED_OPTIONS = 120;

export const GeoSearchSelect: React.FC<GeoSearchSelectProps> = ({
  id,
  label,
  value,
  options,
  disabled = false,
  loading = false,
  placeholder = '',
  searchPlaceholder = 'Buscar...',
  emptyMessage = 'No se encontraron resultados.',
  allowCustomValue = false,
  customValueHelperLabel = 'Usar este valor manualmente',
  error = null,
  testId,
  onSelect,
  onCustomValue,
  onOpen,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');

  const filteredOptions = useMemo(() => {
    const normalized = normalizeGeoSearchText(query);
    if (!normalized) return options;
    return options.filter((opt) => {
      const labelMatch = normalizeGeoSearchText(opt.label).includes(normalized);
      if (labelMatch) return true;
      if (opt.secondaryLabel) {
        return normalizeGeoSearchText(opt.secondaryLabel).includes(normalized);
      }
      return false;
    });
  }, [options, query]);

  const visibleOptions = useMemo(
    () => filteredOptions.slice(0, MAX_RENDERED_OPTIONS),
    [filteredOptions]
  );

  const trimmedQuery = query.trim();
  const hasExactMatch = useMemo(() => {
    if (!trimmedQuery) return false;
    const norm = normalizeGeoSearchText(trimmedQuery);
    return options.some((opt) => normalizeGeoSearchText(opt.label) === norm);
  }, [options, trimmedQuery]);

  const showCustomAction =
    allowCustomValue &&
    Boolean(onCustomValue) &&
    trimmedQuery.length >= 2 &&
    !hasExactMatch;

  useEffect(() => {
    if (!isOpen) return;

    const handleOutside = (event: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setQuery('');
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
        setQuery('');
      }
    };

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && !disabled) {
      const timer = window.setTimeout(() => {
        searchInputRef.current?.focus();
      }, 25);
      return () => window.clearTimeout(timer);
    }
  }, [isOpen, disabled]);

  const handleToggle = () => {
    if (disabled) return;
    setIsOpen((prev) => {
      const next = !prev;
      if (next) {
        setQuery('');
        onOpen?.();
      }
      return next;
    });
  };

  const handleSelectOption = (option: GeoSelectOption) => {
    onSelect(option);
    setIsOpen(false);
    setQuery('');
  };

  const handleConfirmCustom = () => {
    if (!onCustomValue || trimmedQuery.length < 2) return;
    onCustomValue(trimmedQuery);
    setIsOpen(false);
    setQuery('');
  };

  const hasError = Boolean(error);

  return (
    <div ref={containerRef} className="relative w-full">
      <label
        htmlFor={id}
        className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
        style={{ color: '#545454' }}
      >
        {label}
      </label>

      <button
        id={id}
        type="button"
        data-geo-select={testId || id}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-invalid={hasError}
        disabled={disabled}
        onClick={handleToggle}
        style={{ backgroundColor: '#F4F5F7', color: value ? '#545454' : '#A3A3A3' }}
        className={`w-full h-[50px] px-4 rounded-[10px] border bg-[#F4F5F7] text-[12px] font-normal flex items-center justify-between gap-2 text-left transition-[border-color,box-shadow,opacity] ${
          hasError
            ? 'border-red-400 ring-2 ring-red-500/15'
            : isOpen
            ? 'border-[#019F3A] ring-2 ring-[#019F3A]/20'
            : 'border-transparent focus-visible:outline-none focus-visible:border-[#019F3A] focus-visible:ring-2 focus-visible:ring-[#019F3A]/20'
        } ${disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
      >
        <span className={`truncate ${value ? 'text-[#545454]' : 'text-[#A3A3A3]'}`}>
          {value || placeholder}
        </span>

        {loading ? (
          <Loader2
            className="w-4 h-4 text-[#019F3A] animate-spin shrink-0"
            aria-label="Cargando opciones"
          />
        ) : (
          <ChevronRight
            className={`w-4 h-4 text-[#999494] shrink-0 transition-transform duration-150 ${
              isOpen ? 'rotate-90' : ''
            }`}
            strokeWidth={1.7}
            aria-hidden="true"
          />
        )}
      </button>

      {isOpen && !disabled && (
        <div
          role="dialog"
          aria-label={`Seleccionar ${label.replace(/\*$/, '')}`}
          data-geo-select-panel={testId || id}
          className="absolute left-0 right-0 z-50 mt-1.5 rounded-[12px] border border-gray-200 bg-white shadow-xl overflow-hidden"
        >
          <div className="p-2 border-b border-gray-100">
            <div className="relative flex items-center">
              <Search
                className="w-3.5 h-3.5 text-[#999494] absolute left-3 pointer-events-none"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="search"
                data-geo-select-search={testId || id}
                aria-label={`Buscar ${label.replace(/\*$/, '')}`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && showCustomAction && filteredOptions.length === 0) {
                    e.preventDefault();
                    handleConfirmCustom();
                  }
                }}
                placeholder={searchPlaceholder}
                className="w-full min-h-[40px] pl-8 pr-8 py-1.5 text-[12px] text-[#545454] placeholder:text-[#A3A3A3] rounded-[8px] border border-gray-200 bg-[#F4F5F7] focus:outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20"
              />
              {query && (
                <button
                  type="button"
                  aria-label="Limpiar búsqueda"
                  onClick={() => setQuery('')}
                  className="absolute right-2 w-6 h-6 inline-flex items-center justify-center rounded-full text-[#999494] hover:text-[#545454] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <ul
            role="listbox"
            aria-label={label.replace(/\*$/, '')}
            className="max-h-56 overflow-y-auto divide-y divide-gray-100/80"
          >
            {loading ? (
              <li className="px-4 py-4 text-[12px] text-[#999494] flex items-center justify-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#019F3A]" />
                <span>Cargando opciones...</span>
              </li>
            ) : (
              <>
                {showCustomAction && (
                  <li>
                    <button
                      type="button"
                      data-geo-select-custom={testId || id}
                      onClick={handleConfirmCustom}
                      className="w-full min-h-[44px] px-4 py-2.5 flex items-center justify-between gap-2 text-left text-[12px] text-[#019F3A] bg-[#019F3A]/[0.06] hover:bg-[#019F3A]/[0.11] font-semibold transition-colors cursor-pointer"
                    >
                      <span className="truncate">
                        {customValueHelperLabel}: &ldquo;{trimmedQuery}&rdquo;
                      </span>
                    </button>
                  </li>
                )}

                {visibleOptions.length === 0 ? (
                  <li className="px-4 py-4 text-[12px] text-[#999494] text-center">
                    {emptyMessage}
                    {allowCustomValue && onCustomValue && trimmedQuery.length < 2 && (
                      <span className="block mt-1 text-[11px]">
                        Escribí el nombre para cargarlo manualmente.
                      </span>
                    )}
                  </li>
                ) : (
                  visibleOptions.map((option) => {
                    const isSelected =
                      Boolean(value) &&
                      normalizeGeoSearchText(option.label) === normalizeGeoSearchText(value);
                    return (
                      <li key={option.value}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-geo-select-option={option.value}
                          onClick={() => handleSelectOption(option)}
                          className={`w-full min-h-[44px] px-4 py-2.5 flex items-center justify-between gap-2 text-left text-[12px] transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-[#019F3A]/[0.08] text-[#019F3A] font-semibold'
                              : 'text-[#545454] hover:bg-[#F4F5F7]'
                          }`}
                        >
                          <span className="truncate">{option.label}</span>
                          {option.secondaryLabel && (
                            <span className="text-[11px] text-[#999494] shrink-0">
                              {option.secondaryLabel}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })
                )}

                {filteredOptions.length > MAX_RENDERED_OPTIONS && (
                  <li className="px-4 py-2 text-[11px] text-[#999494] text-center bg-[#F9FAFB]">
                    Mostrando {MAX_RENDERED_OPTIONS} de {filteredOptions.length}. Refiná tu búsqueda para ver más.
                  </li>
                )}
              </>
            )}
          </ul>
        </div>
      )}

      {error && (
        <p className="text-[12px] text-red-600 mt-1 font-medium">
          {error}
        </p>
      )}
    </div>
  );
};
