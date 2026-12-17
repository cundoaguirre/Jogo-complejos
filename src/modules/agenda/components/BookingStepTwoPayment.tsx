import React from 'react';
import { AnimatePresence, motion, Reorder, type DragControls } from 'motion/react';
import {
  AlertCircle,
  ChevronRight,
  CircleDollarSign,
  CreditCard,
  GripVertical,
  History,
  Landmark,
  Loader2,
  Search,
  Trash2,
} from 'lucide-react';
import type { BookingPaymentMethod, BookingPaymentRow } from '../types/agenda.types';
import { toBookingMethod } from '../hooks/useCreateMatchModal';
import { buildWhatsappUrl } from '../../../shared/phone';

export interface BookingStepTwoPaymentProps {
  countryCode?: string | null;
  priceTotal: number;
  selectedCourtName: string;
  startTime: string;
  endTimeStr: string;
  dataId?: string | number;
  hasClient: boolean;
  clientDisplayName: string;
  clientDisplayPhone: string;
  isBookingClientBlocked: boolean;
  isBookingClientSearchOpen: boolean;
  setIsBookingClientSearchOpen: React.Dispatch<React.SetStateAction<boolean>>;
  bookingClientBoxRef: React.RefObject<HTMLDivElement | null>;
  userSearch: string;
  setUserSearch: (val: string) => void;
  filteredUsers: any[];
  isLoadingClients?: boolean;
  clientsError?: { message?: string } | Error | null;
  onRetryClients?: () => void;
  hasMoreClients?: boolean;
  isLoadingMoreClients?: boolean;
  onLoadMoreClients?: () => void;
  setData: React.Dispatch<React.SetStateAction<any>>;
  bookingPayments: BookingPaymentRow[];
  setBookingPayments: React.Dispatch<React.SetStateAction<BookingPaymentRow[]>>;
  isBookingFalta: boolean;
  bookingFaltante: number;
  bookingSobrante: number;
  canConfirmBooking: boolean;
  isSubmitting: boolean;
  errorMessage: string | null;
  deleteBookingMenuRowId: string | null;
  setDeleteBookingMenuRowId: React.Dispatch<React.SetStateAction<string | null>>;
  isBookingPaymentSheetOpen: boolean;
  setIsBookingPaymentSheetOpen: React.Dispatch<React.SetStateAction<boolean>>;
  editingBookingPaymentIndex: number | null;
  setEditingBookingPaymentIndex: React.Dispatch<React.SetStateAction<number | null>>;
  orderedBookingMethods: string[];
  bookingSheetDragControls: DragControls;
  onRemovePaymentBlock: (id: string) => void;
  onAutocorrectSobrante: () => void;
  onAddPaymentMethod: (method?: BookingPaymentMethod) => void;
  onChangeBlockMethod: (index: number, newMethod: BookingPaymentMethod) => void;
  onSaveMethodsOrder: (newOrder: string[]) => void;
  onSubmit: () => void;
}

function renderBookingMethodIcon(method: string) {
  const m = method.toLowerCase();
  if (m.includes('transf') || m.includes('transfer')) {
    return (
      <Landmark
        size={22}
        strokeWidth={1.8}
        className="text-gray-600 dark:text-slate-300 shrink-0"
      />
    );
  }
  if (m.includes('tarjeta') || m.includes('crédito') || m.includes('credito') || m.includes('credit')) {
    return (
      <CreditCard
        size={22}
        strokeWidth={1.8}
        className="text-gray-600 dark:text-slate-300 shrink-0"
      />
    );
  }
  if (m.includes('pendiente') || m.includes('fiado')) {
    return (
      <History
        size={22}
        strokeWidth={1.8}
        className="text-gray-600 dark:text-slate-300 shrink-0"
      />
    );
  }
  return (
    <CircleDollarSign
      size={22}
      strokeWidth={1.8}
      className="text-gray-600 dark:text-slate-300 shrink-0"
    />
  );
}

export const BookingStepTwoPayment: React.FC<BookingStepTwoPaymentProps> = ({
  countryCode,
  priceTotal,
  selectedCourtName,
  startTime,
  endTimeStr,
  dataId,
  hasClient,
  clientDisplayName,
  clientDisplayPhone,
  isBookingClientBlocked,
  isBookingClientSearchOpen,
  setIsBookingClientSearchOpen,
  bookingClientBoxRef,
  userSearch,
  setUserSearch,
  filteredUsers,
  isLoadingClients = false,
  clientsError = null,
  onRetryClients,
  hasMoreClients = false,
  isLoadingMoreClients = false,
  onLoadMoreClients,
  setData,
  bookingPayments,
  setBookingPayments,
  isBookingFalta,
  bookingFaltante,
  bookingSobrante,
  canConfirmBooking,
  isSubmitting,
  errorMessage,
  deleteBookingMenuRowId,
  setDeleteBookingMenuRowId,
  isBookingPaymentSheetOpen,
  setIsBookingPaymentSheetOpen,
  editingBookingPaymentIndex,
  setEditingBookingPaymentIndex,
  orderedBookingMethods,
  bookingSheetDragControls,
  onRemovePaymentBlock,
  onAutocorrectSobrante,
  onAddPaymentMethod,
  onChangeBlockMethod,
  onSaveMethodsOrder,
  onSubmit,
}) => {
  return (
    <>
      <div
        className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4"
        onClick={() => {
          setIsBookingClientSearchOpen(false);
          setDeleteBookingMenuRowId(null);
        }}
      >
        {/* Resumen centrado */}
        <div className="text-center pt-2 pb-1 space-y-1">
          <span className="text-xs text-gray-400 font-medium lowercase block">
            total a cobrar
          </span>
          <span className="text-4xl font-black text-gray-900 dark:text-white font-mono tracking-tight block">
            ${priceTotal.toLocaleString()}
          </span>
          <div className="max-w-[240px] sm:max-w-[260px] mx-auto pt-1.5 flex items-center justify-between gap-4 text-left">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400 truncate">
              {selectedCourtName}
            </span>
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400 shrink-0">
              {startTime} a {endTimeStr} hs
            </span>
          </div>
        </div>

        {/* Fila Cliente */}
        <div
          ref={bookingClientBoxRef}
          className="space-y-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          {!hasClient ? (
            <div>
              <button
                type="button"
                onClick={() => setIsBookingClientSearchOpen(!isBookingClientSearchOpen)}
                className={`text-left font-bold text-sm cursor-pointer block ${
                  isBookingClientBlocked
                    ? 'text-red-600'
                    : 'text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white'
                }`}
              >
                {isBookingClientBlocked
                  ? '+ Añadir cliente (Obligatorio) *'
                  : '+ Añadir cliente (opcional)'}
              </button>

              {isBookingClientSearchOpen && (
                <div className="mt-2 p-3 bg-white dark:bg-slate-800 rounded-2xl border border-gray-100 dark:border-slate-700 shadow-lg space-y-2">
                  <div className="relative">
                    <Search
                      size={14}
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"
                    />
                    <input
                      type="text"
                      placeholder="Buscar por nombre o teléfono..."
                      value={userSearch}
                      onChange={(e) => setUserSearch(e.target.value)}
                      className="w-full h-8 pl-8 pr-3 rounded-xl bg-gray-50 dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-medium text-gray-900 dark:text-white outline-none focus:ring-1 focus:ring-[#129D44]"
                      autoFocus
                    />
                  </div>

                  <div className="max-h-28 overflow-y-auto divide-y divide-gray-100 dark:divide-slate-700 text-xs">
                    {filteredUsers.length === 0 ? (
                      isLoadingClients ? (
                        <div className="p-2.5 text-center text-gray-500 flex items-center justify-center gap-1.5">
                          <Loader2 size={13} className="animate-spin text-[#129D44]" />
                          <span>Cargando clientes...</span>
                        </div>
                      ) : clientsError ? (
                        <div className="p-2.5 text-center text-red-600 space-y-1.5">
                          <p>Error cargando clientes.</p>
                          {onRetryClients && (
                            <button
                              type="button"
                              onClick={onRetryClients}
                              className="px-2.5 py-1 rounded-lg bg-red-600 text-white font-bold text-[11px] cursor-pointer"
                            >
                              Reintentar
                            </button>
                          )}
                        </div>
                      ) : (
                        <p className="p-2 text-gray-400 text-center">
                          No hay clientes disponibles
                        </p>
                      )
                    ) : (
                      <>
                        {filteredUsers.map((u, uIdx) => (
                          <div
                            key={`booking-client-opt-${u.id || uIdx}-${uIdx}`}
                            onClick={() => {
                              setData((prev: any) => ({
                                ...prev,
                                host_id: u.id,
                                userId: u.id,
                                clientName: u.name,
                                clientPhone: u.phone || '',
                                clientEmail: u.email || '',
                                canonicalId: u.canonicalId,
                                canonicalName: u.canonicalName,
                                historicalId: u.historicalId,
                                historicalIds: u.historicalIds,
                              }));
                              setIsBookingClientSearchOpen(false);
                              setUserSearch('');
                            }}
                            className="p-2 hover:bg-emerald-50 dark:hover:bg-slate-700/60 rounded-lg flex items-center justify-between cursor-pointer transition-colors"
                          >
                            <div>
                              <p className="font-bold text-gray-900 dark:text-white">
                                {u.name}
                              </p>
                              <p className="text-[11px] text-[#129D44] font-mono">
                                {u.phone || '-'}
                              </p>
                            </div>
                          </div>
                        ))}
                        {hasMoreClients && onLoadMoreClients && (
                          <div className="p-2 text-center">
                            <button
                              type="button"
                              disabled={isLoadingMoreClients}
                              onClick={(e) => {
                                e.stopPropagation();
                                onLoadMoreClients();
                              }}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-[#129D44] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 cursor-pointer disabled:opacity-50"
                            >
                              {isLoadingMoreClients ? 'Cargando más...' : 'Cargar más clientes'}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between py-1">
              <div className="min-w-0">
                <p className="text-sm font-bold text-gray-900 dark:text-white truncate">
                  {clientDisplayName}
                </p>
                {clientDisplayPhone ? (
                  <p
                    onClick={() => {
                      const waUrl = buildWhatsappUrl(clientDisplayPhone, { countryCode });
                      if (waUrl) window.open(waUrl, '_blank');
                    }}
                    className="text-xs font-mono text-[#129D44] hover:underline cursor-pointer"
                    title="Enviar WhatsApp"
                  >
                    {clientDisplayPhone}
                  </p>
                ) : (
                  <p className="text-xs text-gray-400 font-mono">Sin teléfono</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setData((prev: any) => ({
                    ...prev,
                    host_id: '',
                    userId: '',
                    clientName: '',
                    clientPhone: '',
                    clientEmail: '',
                    canonicalId: undefined,
                    canonicalName: undefined,
                    historicalId: undefined,
                    historicalIds: undefined,
                  }));
                }}
                className="p-1.5 text-gray-400 hover:text-rose-500 rounded-lg cursor-pointer transition-colors"
                title="Quitar cliente"
              >
                <Trash2 size={16} />
              </button>
            </div>
          )}
        </div>

        {/* Filas de Métodos de Pago */}
        <div className="space-y-2 pt-1">
          <div className="text-sm font-bold text-gray-600 dark:text-slate-300 text-left">
            Método de pago
          </div>

          <div className="space-y-1.5">
            {bookingPayments.map((p, idx) => {
              const isDeleteOpen = deleteBookingMenuRowId === p.id;

              return (
                <div
                  key={`bpay-row-${p.id}-${idx}`}
                  className="bg-transparent border-none shadow-none py-1.5 relative"
                >
                  <div className="flex items-center justify-between w-full">
                    <div
                      onClick={() => {
                        setEditingBookingPaymentIndex(idx);
                        setIsBookingPaymentSheetOpen(true);
                      }}
                      className="flex items-center gap-2.5 flex-1 min-w-0 cursor-pointer py-1"
                    >
                      {renderBookingMethodIcon(p.method)}
                      <span className="font-black text-sm text-gray-900 dark:text-white truncate">
                        {p.method}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <input
                        type="number"
                        min={0}
                        placeholder="0"
                        value={p.amount}
                        onChange={(e) => {
                          const val = e.target.value;
                          setBookingPayments((prev) => {
                            const copy = [...prev];
                            copy[idx] = {
                              ...copy[idx],
                              amount: val === '' ? '' : Number(val),
                            };
                            return copy;
                          });
                        }}
                        className={`border-0 border-none ring-0 focus:ring-0 outline-none rounded-lg px-3 py-1.5 w-24 text-center font-bold text-xs sm:text-sm transition-colors ${
                          isBookingFalta
                            ? 'bg-[#fce8e8] text-gray-900 dark:bg-red-950/50 dark:text-white'
                            : 'bg-emerald-100 text-[#129D44] dark:bg-emerald-950/60 dark:text-emerald-400 font-black'
                        }`}
                      />

                      <div className="relative shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteBookingMenuRowId(isDeleteOpen ? null : p.id);
                          }}
                          className="p-1 text-gray-400 hover:text-gray-600 rounded-lg cursor-pointer transition-colors"
                        >
                          <ChevronRight size={18} />
                        </button>

                        {isDeleteOpen && (
                          <div className="absolute right-0 top-full mt-1 z-30 animate-in fade-in zoom-in-95 duration-150">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRemovePaymentBlock(p.id);
                                setDeleteBookingMenuRowId(null);
                              }}
                              className="px-3 py-1.5 bg-white dark:bg-slate-800 rounded-xl shadow-xl border border-gray-200 dark:border-slate-700 text-gray-500 dark:text-slate-300 hover:text-gray-700 text-xs font-medium flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                            >
                              <Trash2 size={13} />
                              <span>Borrar método de pago</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {bookingFaltante > 0 && (
                    <div className="text-right pr-7 mt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setBookingPayments((prev) => {
                            const copy = [...prev];
                            const cur = Number(copy[idx].amount) || 0;
                            copy[idx] = { ...copy[idx], amount: cur + bookingFaltante };
                            return copy;
                          });
                        }}
                        className="text-[11px] font-bold text-rose-600 underline cursor-pointer"
                      >
                        Faltan ${bookingFaltante.toLocaleString()}
                      </button>
                    </div>
                  )}

                  {bookingSobrante > 0 && (
                    <div className="text-right pr-7 mt-0.5">
                      <button
                        type="button"
                        onClick={onAutocorrectSobrante}
                        className="text-[11px] font-bold text-[#129D44] underline cursor-pointer"
                      >
                        Sobran ${bookingSobrante.toLocaleString()}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {bookingFaltante > 0 && (
            <button
              type="button"
              onClick={() => {
                setEditingBookingPaymentIndex(null);
                setIsBookingPaymentSheetOpen(true);
              }}
              className="w-full py-2.5 rounded-xl bg-transparent border border-gray-200 dark:border-slate-700 text-center font-bold text-xs sm:text-sm text-gray-700 dark:text-slate-100 hover:bg-gray-50/50 transition-colors cursor-pointer"
            >
              + agregar método de pago
            </button>
          )}
        </div>

        {errorMessage && (
          <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-xl text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-2">
            <AlertCircle size={16} className="shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Botón Principal Inferior en Paso 2 de Reservas */}
        <div className="pt-2">
          <button
            type="button"
            onClick={onSubmit}
            disabled={!canConfirmBooking}
            className="w-full py-3.5 bg-[#129D44] hover:bg-[#099609] text-white font-black text-sm rounded-2xl shadow-lg shadow-[#129D44]/25 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSubmitting ? 'Guardando...' : dataId ? 'Guardar Cambios' : 'Confirmar Reserva'}
          </button>
        </div>
      </div>

      {/* Sub-Bottom Sheet para selección de método de pago */}
      <AnimatePresence>
        {isBookingPaymentSheetOpen && (
          <div
            className="fixed inset-0 z-[80] flex flex-col justify-end bg-black/60 backdrop-blur-xs select-none"
            onClick={() => {
              setIsBookingPaymentSheetOpen(false);
              setEditingBookingPaymentIndex(null);
            }}
          >
            <motion.div
              drag="y"
              dragConstraints={{ top: 0, bottom: 0 }}
              dragElastic={{ top: 0, bottom: 0.8 }}
              onDragEnd={(_, info) => {
                if (info.offset.y > 100 || info.velocity.y > 500) {
                  setIsBookingPaymentSheetOpen(false);
                  setEditingBookingPaymentIndex(null);
                }
              }}
              dragControls={bookingSheetDragControls}
              dragListener={false}
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={{ type: 'spring', damping: 28, stiffness: 300 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-lg mx-auto bg-white dark:bg-slate-900 rounded-t-[32px] p-5 shadow-2xl border-t border-x border-gray-100 dark:border-slate-800"
            >
              <div
                onPointerDown={(e) => bookingSheetDragControls.start(e)}
                className="touch-none cursor-grab active:cursor-grabbing text-center space-y-1 -mt-1 mb-2"
              >
                <div className="w-12 h-1.5 bg-gray-300 dark:bg-slate-700 rounded-full mx-auto mb-2 shrink-0" />
                <h4 className="font-black text-base text-gray-900 dark:text-white">
                  {editingBookingPaymentIndex !== null
                    ? 'Cambiar método de pago'
                    : 'Agregar método de pago'}
                </h4>
                <p className="text-xs text-gray-400">
                  mantené presionado para ordenar los métodos de pago según tu preferencia
                </p>
              </div>

              <Reorder.Group
                axis="y"
                values={orderedBookingMethods}
                onReorder={onSaveMethodsOrder}
                className="space-y-2 py-2"
              >
                {orderedBookingMethods.map((m) => (
                  <Reorder.Item
                    key={`reorder-booking-sheet-${m}`}
                    value={m}
                    className="p-3.5 bg-gray-50 dark:bg-slate-800 rounded-2xl border border-gray-200/80 dark:border-slate-700 flex items-center justify-between cursor-pointer hover:border-gray-400 transition-colors shadow-2xs"
                    onClick={() => {
                      if (editingBookingPaymentIndex !== null) {
                        onChangeBlockMethod(
                          editingBookingPaymentIndex,
                          toBookingMethod(m)
                        );
                      } else {
                        onAddPaymentMethod(toBookingMethod(m));
                      }
                      setIsBookingPaymentSheetOpen(false);
                      setEditingBookingPaymentIndex(null);
                    }}
                  >
                    <div className="flex items-center gap-3">
                      {renderBookingMethodIcon(m)}
                      <span className="font-black text-sm text-gray-900 dark:text-white">
                        {m}
                      </span>
                    </div>
                    <div
                      className="p-2 text-gray-400 cursor-grab active:cursor-grabbing hover:text-gray-600"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <GripVertical size={18} />
                    </div>
                  </Reorder.Item>
                ))}
              </Reorder.Group>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </>
  );
};
