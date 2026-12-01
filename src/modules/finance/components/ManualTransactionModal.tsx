import React, { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { auth } from '../../../lib/firebase';
import { executeManualFinanceTransaction } from '../../../lib/firestoreSync';
import { cn } from '../../../lib/utils';
import type { FinancialPaymentMethod, Product, ProductCategory } from '../../../types';

export interface ManualTransactionModalProps {
  isOpen: boolean;
  onClose: () => void;
  complexId: string;
  expenseCategories: ProductCategory[];
  expenseItems: Product[];
}

const INITIAL_TX_STATE = {
  type: 'income' as 'income' | 'expense',
  amount: '',
  category: 'Alquiler de Cancha',
  paymentMethod: 'Transferencia',
  description: ''
};

export const ManualTransactionModal: React.FC<ManualTransactionModalProps> = ({
  isOpen,
  onClose,
  complexId,
  expenseCategories,
  expenseItems
}) => {
  const [newTx, setNewTx] = useState(INITIAL_TX_STATE);
  const [customCategory, setCustomCategory] = useState('');
  const [selectedExpenseItemName, setSelectedExpenseItemName] = useState<string>('');

  const handleSaveTx = async (e: React.FormEvent) => {
    e.preventDefault();
    const amountVal = Number(newTx.amount);
    if (isNaN(amountVal) || amountVal <= 0) return;

    const categoryToSave = newTx.category === 'Otro' && customCategory ? customCategory.trim() : newTx.category;
    const conceptToSave = selectedExpenseItemName
      ? selectedExpenseItemName
      : newTx.description?.trim() || categoryToSave;

    const paymentMethodMap: Record<string, FinancialPaymentMethod> = {
      Efectivo: 'cash',
      Transferencia: 'transfer',
      Tarjeta: 'credit',
      MercadoPago: 'mercado_pago'
    };
    const mappedPaymentMethod: FinancialPaymentMethod = paymentMethodMap[newTx.paymentMethod] || 'cash';

    try {
      await executeManualFinanceTransaction({
        complexId,
        type: newTx.type,
        amount: amountVal,
        category: categoryToSave,
        concept: conceptToSave,
        description: newTx.description || `${newTx.paymentMethod} - ${conceptToSave}`,
        paymentMethod: mappedPaymentMethod,
        operatorId: auth.currentUser?.uid || 'administrador',
        idempotencyKey: `manual_tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      });

      onClose();
      setNewTx(INITIAL_TX_STATE);
      setCustomCategory('');
      setSelectedExpenseItemName('');
    } catch (err) {
      console.warn('Error saving tx to Firestore:', err);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div
          key="modal-new-tx-backdrop"
          className="fixed inset-0 z-[60] flex items-end justify-center bg-black/50 backdrop-blur-sm"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }}
        >
          <motion.div
            key="modal-new-tx-sheet"
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            onClick={(e) => e.stopPropagation()}
            className="bg-white w-full max-w-lg rounded-t-3xl p-6 shadow-2xl max-h-[85vh] overflow-y-auto"
          >
            <div className="flex justify-between items-center mb-6">
              <h3 className="font-bold text-xl text-gray-900">Nueva Transacción</h3>
              <button
                type="button"
                onClick={onClose}
                className="p-2 bg-gray-100 rounded-full text-gray-500 hover:bg-gray-200 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            <form className="space-y-6" onSubmit={handleSaveTx}>
              <div className="flex bg-gray-100 p-1 rounded-xl">
                <button
                  type="button"
                  onClick={() => setNewTx({ ...newTx, type: 'income', category: 'Alquiler de Cancha' })}
                  className={cn(
                    'flex-1 py-2 rounded-lg font-bold text-sm transition-all',
                    newTx.type === 'income' ? 'bg-white text-emerald-600 shadow-sm' : 'text-gray-500'
                  )}
                >
                  Ingreso
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const firstCat = expenseCategories[0]?.id || 'Servicios';
                    setNewTx({ ...newTx, type: 'expense', category: firstCat });
                  }}
                  className={cn(
                    'flex-1 py-2 rounded-lg font-bold text-sm transition-all',
                    newTx.type === 'expense' ? 'bg-white text-red-600 shadow-sm' : 'text-gray-500'
                  )}
                >
                  Gasto
                </button>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">Monto ($)</label>
                <input
                  type="number"
                  required
                  min="1"
                  value={newTx.amount}
                  onChange={(e) => setNewTx({ ...newTx, amount: e.target.value })}
                  placeholder="0"
                  className="w-full text-3xl font-black text-gray-900 border-b-2 border-gray-200 focus:border-emerald-500 outline-none pb-2"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                  Categoría / Rubro
                </label>
                <select
                  value={newTx.category}
                  onChange={(e) => {
                    const selectedVal = e.target.value;
                    setNewTx({ ...newTx, category: selectedVal });
                    if (selectedVal !== 'Otro') {
                      setCustomCategory('');
                    }
                    setSelectedExpenseItemName('');
                  }}
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl font-medium text-gray-700 outline-none focus:border-emerald-500"
                >
                  {newTx.type === 'income' ? (
                    <>
                      <option value="Alquiler de Cancha">Alquiler de Cancha</option>
                      <option value="Venta Mostrador">Venta Mostrador</option>
                      <option value="Escuelita / Clases">Escuelita / Clases</option>
                      <option value="Torneo">Inscripción Torneo</option>
                      <option value="Otro">Otro Ingreso (Especificar)</option>
                    </>
                  ) : (
                    <>
                      {expenseCategories.length > 0 ? (
                        expenseCategories.map((cat, idx) => (
                          <option key={`exp-cat-${cat.id || idx}-${idx}`} value={cat.name}>
                            {cat.name}
                          </option>
                        ))
                      ) : (
                        <>
                          <option value="Servicios">Servicios (Luz, Agua, Gas, Internet)</option>
                          <option value="Mantenimiento">Mantenimiento de Canchas / Instalaciones</option>
                          <option value="Sueldos">Personal / Sueldos</option>
                          <option value="Mercadería">Compra de Bebidas / Insumos Mostrador</option>
                          <option value="Alquiler del Predio">Alquiler del Predio</option>
                          <option value="Impuestos">Impuestos / Tasas</option>
                        </>
                      )}
                      <option value="Otro">Otro Egreso (Especificar)</option>
                    </>
                  )}
                </select>

                {/* Campo para especificar rubro personalizado si elige Otro */}
                {newTx.category === 'Otro' && (
                  <div className="mt-2.5">
                    <input
                      type="text"
                      required
                      value={customCategory}
                      onChange={(e) => setCustomCategory(e.target.value)}
                      placeholder="Escribe el nombre del rubro / categoría..."
                      className="w-full p-3 bg-white border border-emerald-500 rounded-xl font-medium text-gray-700 outline-none text-sm"
                      autoFocus
                    />
                  </div>
                )}

                {/* Selector de concepto / ítem predefinido cuando es Egreso */}
                {newTx.type === 'expense' &&
                  newTx.category !== 'Otro' &&
                  (() => {
                    const itemsForCat = expenseItems.filter(
                      (it) => it.categoryId === newTx.category && it.status !== 'inactivo'
                    );
                    if (itemsForCat.length === 0) return null;
                    return (
                      <div className="mt-2.5">
                        <label className="block text-[11px] font-bold text-gray-400 uppercase tracking-wider mb-1">
                          Concepto predefinido de &quot;{newTx.category}&quot;
                        </label>
                        <select
                          value={selectedExpenseItemName}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSelectedExpenseItemName(val);
                            const found = itemsForCat.find((i) => i.name === val);
                            if (found && Number(found.purchasePrice || 0) > 0) {
                              setNewTx((prev) => ({ ...prev, amount: String(found.purchasePrice) }));
                            }
                          }}
                          className="w-full p-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-semibold text-gray-700 outline-none"
                        >
                          <option value="">Seleccionar concepto frecuente (opcional)...</option>
                          {itemsForCat.map((it, idx) => (
                            <option key={`exp-it-opt-${it.id || idx}-${idx}`} value={it.name}>
                              {it.name}{' '}
                              {Number(it.purchasePrice || 0) > 0
                                ? `($${Number(it.purchasePrice).toLocaleString('es-AR')})`
                                : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })()}
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                  Método de Pago
                </label>
                <select
                  value={newTx.paymentMethod}
                  onChange={(e) => setNewTx({ ...newTx, paymentMethod: e.target.value })}
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl font-medium text-gray-700 outline-none focus:border-emerald-500"
                >
                  <option value="Efectivo">Efectivo</option>
                  <option value="Transferencia">Transferencia Bancaria</option>
                  <option value="Tarjeta">Tarjeta de Débito/Crédito</option>
                  <option value="MercadoPago">Mercado Pago</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
                  Descripción (Opcional)
                </label>
                <input
                  type="text"
                  value={newTx.description}
                  onChange={(e) => setNewTx({ ...newTx, description: e.target.value })}
                  placeholder="Detalle o nota interna..."
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl font-medium text-gray-700 outline-none focus:border-emerald-500"
                />
              </div>

              <button
                type="submit"
                className={cn(
                  'w-full py-4 text-white font-bold rounded-xl shadow-lg transition-transform active:scale-95 cursor-pointer',
                  newTx.type === 'income'
                    ? 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-200'
                    : 'bg-red-600 hover:bg-red-700 shadow-red-200'
                )}
              >
                Registrar {newTx.type === 'income' ? 'Ingreso' : 'Gasto'}
              </button>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
