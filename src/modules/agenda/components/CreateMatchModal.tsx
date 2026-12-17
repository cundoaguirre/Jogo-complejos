import React from 'react';
import { motion } from 'motion/react';
import { ChevronLeft, Trash2, X } from 'lucide-react';
import { cn } from '../../../lib/utils';
import { NewUserModal } from '../../../components/NewUserModal';
import { BookingStepOneForm } from './BookingStepOneForm';
import { BookingStepTwoPayment } from './BookingStepTwoPayment';
import { useCreateMatchModal } from '../hooks/useCreateMatchModal';
import type { CreateMatchModalProps } from '../types/agenda.types';

export const CreateMatchModal: React.FC<CreateMatchModalProps> = (props) => {
  const {
    isOpen,
    onClose,
    courts,
    users = [],
    initialData,
    onCancelBooking,
    onDeleteBooking,
  } = props;

  const modal = useCreateMatchModal(props);

  if (!isOpen) return null;

  const {
    isStaff,
    isDirectoryMode,
    step,
    setStep,
    data,
    setData,
    selectedCourt,
    selectedDuration,
    durationOptions,
    priceTotal,
    allHalfHourSlots,
    displayHours,
    isClosedDay,
    isLoadingAvailability,
    availabilityError,
    retryAvailability,
    isJogoCreated,
    endTimeStr,
    errorMessage,
    setErrorMessage,
    isSubmitting,
    isSelectUserOpen,
    setIsSelectUserOpen,
    userSearch,
    setUserSearch,
    userSearchInputRef,
    filteredUsers,
    effectiveIsLoadingClients,
    effectiveClientsError,
    effectiveRetryClients,
    hasMoreClients,
    isLoadingMoreClients,
    onLoadMoreClients,
    isAddingNewUser,
    setIsAddingNewUser,
    hasClient,
    clientDisplayName,
    clientDisplayPhone,
    isBookingClientBlocked,
    isBookingClientSearchOpen,
    setIsBookingClientSearchOpen,
    bookingClientBoxRef,
    bookingPayments,
    setBookingPayments,
    bookingFaltante,
    bookingSobrante,
    isBookingFalta,
    isBookingMathExact,
    canConfirmBooking,
    deleteBookingMenuRowId,
    setDeleteBookingMenuRowId,
    isBookingPaymentSheetOpen,
    setIsBookingPaymentSheetOpen,
    editingBookingPaymentIndex,
    setEditingBookingPaymentIndex,
    orderedBookingMethods,
    bookingSheetDragControls,
    isCourtOccupiedForTime,
    isCourtSwitchDisabled,
    complexCountryCode,
    handleCourtChange,
    handleProceedToPayment,
    handleSubmit,
    handleSaveFromNewUserModal,
    handleAddNewBookingPaymentMethod,
    handleChangeBookingBlockMethod,
    handleRemoveBookingPaymentBlock,
    handleAutocorrectBookingSobrante,
    handleSaveBookingMethodsOrder,
  } = modal;

  const isStepOneDisabled =
    isSubmitting ||
    (!data.host_id && !data.clientName) ||
    !data.date ||
    !data.time ||
    !data.court_id ||
    Boolean(availabilityError && !(data.status === 'cancelado' || data.status === 'cancelled'));

  return (
    <>
      <div
        className="fixed inset-0 z-[70] flex flex-col justify-end bg-black/60 backdrop-blur-xs p-0 sm:p-4"
        onClick={onClose}
      >
        <motion.div
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', damping: 28, stiffness: 300 }}
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-lg rounded-t-[32px] sm:rounded-3xl bg-[#f4f6f7] dark:bg-slate-900 border-t border-x border-gray-100 dark:border-slate-800 shadow-2xl overflow-hidden mx-auto flex flex-col max-h-[92vh]"
        >
          {/* Barra gris de arrastre */}
          <div className="w-12 h-1.5 bg-gray-300 dark:bg-slate-700 rounded-full mx-auto mt-3 mb-2 shrink-0" />

          {/* Cabecera según Paso 1 o Paso 2 */}
          {step === 1 ? (
            <div className="px-4 sm:px-5 pb-3 border-b border-gray-100 dark:border-slate-800 shrink-0 space-y-2.5 bg-[#f4f6f7] dark:bg-slate-900">
              <div className="relative flex items-center justify-center min-h-[28px]">
                <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white text-center">
                  {data.id ? 'Editar reserva' : 'Crear reserva'}
                </h2>

                <div className="absolute right-0 flex items-center gap-1">
                  {data.id && onDeleteBooking && !isStaff && !isJogoCreated && (
                    <button
                      type="button"
                      onClick={() => onDeleteBooking(initialData || data)}
                      className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors cursor-pointer"
                      title="Eliminar reserva definitivamente"
                    >
                      <Trash2 size={18} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onClose();
                    }}
                    className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 p-1 cursor-pointer"
                    aria-label="Cerrar"
                  >
                    <X size={18} />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4 pt-0.5">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="cursor-pointer text-left flex flex-col items-center"
                >
                  <span
                    className={cn(
                      'text-xs sm:text-sm pb-1.5 block text-center transition-colors',
                      step === 1
                        ? 'font-bold text-slate-900 dark:text-white'
                        : 'font-semibold text-slate-400'
                    )}
                  >
                    Datos de la reserva
                  </span>
                  <div
                    className={cn(
                      'h-1 rounded-full w-full transition-all',
                      step === 1
                        ? 'bg-[#0f9d42]'
                        : 'bg-slate-200 dark:bg-slate-700'
                    )}
                  />
                </button>
                <button
                  type="button"
                  onClick={handleProceedToPayment}
                  className="cursor-pointer text-left flex flex-col items-center"
                >
                  <span className="text-xs sm:text-sm pb-1.5 block text-center transition-colors font-semibold text-slate-400">
                    Registrar cobro
                  </span>
                  <div className="h-1 rounded-full w-full transition-all bg-slate-200 dark:bg-slate-700" />
                </button>
              </div>
            </div>
          ) : (
            <div className="shrink-0 px-4 py-3 sm:px-5 sm:py-3.5 border-b border-gray-100 dark:border-slate-800 flex items-center justify-between bg-white dark:bg-slate-900 z-20">
              <button
                type="button"
                onClick={() => {
                  setErrorMessage(null);
                  setStep(1);
                }}
                className="p-1 rounded-xl hover:bg-gray-100 dark:hover:bg-slate-800 text-gray-800 dark:text-white transition-colors cursor-pointer"
                title="Volver al Paso 1"
              >
                <ChevronLeft size={24} />
              </button>
              <h3 className="text-base sm:text-lg font-black text-gray-900 dark:text-white flex-1 text-center pr-6">
                Cobro de reservas
              </h3>
            </div>
          )}

          {step === 1 ? (
            <>
              <BookingStepOneForm
                data={data}
                setData={setData}
                courts={courts}
                selectedCourt={selectedCourt}
                priceTotal={priceTotal}
                selectedDuration={selectedDuration}
                durationOptions={durationOptions}
                selectedUserName={clientDisplayName}
                isSelectUserOpen={isSelectUserOpen}
                setIsSelectUserOpen={setIsSelectUserOpen}
                userSearch={userSearch}
                setUserSearch={setUserSearch}
                userSearchInputRef={userSearchInputRef}
                filteredUsers={filteredUsers}
                isLoadingClients={effectiveIsLoadingClients}
                clientsError={effectiveClientsError}
                onRetryClients={effectiveRetryClients}
                hasMoreClients={hasMoreClients}
                isLoadingMoreClients={isLoadingMoreClients}
                onLoadMoreClients={onLoadMoreClients}
                onOpenNewUser={() => setIsAddingNewUser(true)}
                allHalfHourSlots={allHalfHourSlots}
                displayHours={displayHours}
                isCourtOccupiedForTime={isCourtOccupiedForTime}
                isCourtSwitchDisabled={isCourtSwitchDisabled}
                onCourtChange={handleCourtChange}
                errorMessage={errorMessage}
                isClosedDay={isClosedDay}
                isLoadingAvailability={isLoadingAvailability}
                availabilityError={availabilityError}
                onRetryAvailability={retryAvailability}
              />

              <div className="flex flex-col gap-2 px-4 sm:px-5 py-3.5 shrink-0 bg-[#f4f6f7] dark:bg-slate-900">
                <button
                  type="button"
                  onClick={
                    data.id && isBookingMathExact ? handleSubmit : handleProceedToPayment
                  }
                  disabled={isStepOneDisabled}
                  className={cn(
                    'w-full py-3.5 rounded-2xl font-bold text-sm sm:text-base transition-colors cursor-pointer',
                    isStepOneDisabled
                      ? 'bg-slate-300 dark:bg-slate-700 text-white cursor-not-allowed'
                      : 'bg-[#0f9d42] hover:bg-emerald-700 text-white shadow-sm'
                  )}
                >
                  {data.id && isBookingMathExact ? 'Guardar cambios' : 'Continuar'}
                </button>

                {data.id &&
                  data.status !== 'cancelado' &&
                  data.status !== 'cancelled' &&
                  onCancelBooking &&
                  !isJogoCreated && (
                    <button
                      type="button"
                      onClick={() => onCancelBooking(initialData || data)}
                      disabled={isSubmitting}
                      className="w-full py-2 rounded-xl font-bold text-xs sm:text-sm text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      Cancelar reserva
                    </button>
                  )}
              </div>
            </>
          ) : (
            <BookingStepTwoPayment
              countryCode={complexCountryCode}
              priceTotal={priceTotal}
              selectedCourtName={selectedCourt?.name || 'Cancha'}
              startTime={data.time}
              endTimeStr={endTimeStr}
              dataId={data.id}
              hasClient={hasClient}
              clientDisplayName={clientDisplayName}
              clientDisplayPhone={clientDisplayPhone}
              isBookingClientBlocked={isBookingClientBlocked}
              isBookingClientSearchOpen={isBookingClientSearchOpen}
              setIsBookingClientSearchOpen={setIsBookingClientSearchOpen}
              bookingClientBoxRef={bookingClientBoxRef}
              userSearch={userSearch}
              setUserSearch={setUserSearch}
              filteredUsers={filteredUsers}
              isLoadingClients={effectiveIsLoadingClients}
              clientsError={effectiveClientsError}
              onRetryClients={effectiveRetryClients}
              hasMoreClients={hasMoreClients}
              isLoadingMoreClients={isLoadingMoreClients}
              onLoadMoreClients={onLoadMoreClients}
              setData={setData}
              bookingPayments={bookingPayments}
              setBookingPayments={setBookingPayments}
              isBookingFalta={isBookingFalta}
              bookingFaltante={bookingFaltante}
              bookingSobrante={bookingSobrante}
              canConfirmBooking={canConfirmBooking}
              isSubmitting={isSubmitting}
              errorMessage={errorMessage}
              deleteBookingMenuRowId={deleteBookingMenuRowId}
              setDeleteBookingMenuRowId={setDeleteBookingMenuRowId}
              isBookingPaymentSheetOpen={isBookingPaymentSheetOpen}
              setIsBookingPaymentSheetOpen={setIsBookingPaymentSheetOpen}
              editingBookingPaymentIndex={editingBookingPaymentIndex}
              setEditingBookingPaymentIndex={setEditingBookingPaymentIndex}
              orderedBookingMethods={orderedBookingMethods}
              bookingSheetDragControls={bookingSheetDragControls}
              onRemovePaymentBlock={handleRemoveBookingPaymentBlock}
              onAutocorrectSobrante={handleAutocorrectBookingSobrante}
              onAddPaymentMethod={handleAddNewBookingPaymentMethod}
              onChangeBlockMethod={handleChangeBookingBlockMethod}
              onSaveMethodsOrder={handleSaveBookingMethodsOrder}
              onSubmit={handleSubmit}
            />
          )}
        </motion.div>
      </div>

      {isAddingNewUser && (
        <NewUserModal
          isOpen={isAddingNewUser}
          complexId={props.complexId}
          countryCode={complexCountryCode}
          existingUsers={isDirectoryMode ? [] : users}
          onClose={() => setIsAddingNewUser(false)}
          onSave={handleSaveFromNewUserModal}
        />
      )}
    </>
  );
};
