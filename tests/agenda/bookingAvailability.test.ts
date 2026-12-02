import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAvailableBookingHours,
  getAvailableDurationsForSlot,
  getVenueHalfHourSlots,
  getVenueScheduleWindow,
  isCourtOccupiedAtBookingTime,
  resolveBookingInterval,
  resolveBookingTemporalForAgenda,
  type VenueScheduleInput,
} from '../../src/modules/agenda/domain/bookingAvailability';
import { resolveBookingForPersistence } from '../../src/lib/bookingLockProtocol';
import { normalizeComplexSchedule } from '../../src/shared/temporal';

const COURTS = [
  { id: 'c1', name: 'Cancha 1', blockedCourts: ['c3'] },
  { id: 'c2', name: 'Cancha 2' },
  { id: 'c3', name: 'Cancha Unificada' },
];

// 2026-12-01 es martes
const TUESDAY = '2026-12-01';
// 2026-12-02 es miércoles
const WEDNESDAY = '2026-12-02';

test('bookingAvailability domain rules', async (t) => {
  await t.test('1. Límites de apertura, cierre, días cerrados, 24:00/00:00 y fallback canónico', () => {
    const venue: VenueScheduleInput = {
      hours: [
        { day: 'Martes', open: true, start: '18:00', end: '22:00', crossesMidnight: false },
        { day: 'Miércoles', open: false, start: '14:00', end: '00:00', crossesMidnight: true },
        { day: 'Jueves', open: true, start: '14:30', end: '17:30', crossesMidnight: false },
        { day: 'Viernes', open: true, start: '21:00', end: '00:00', crossesMidnight: false },
        { day: 'Sábado', open: true, start: '21:00', end: '02:00', crossesMidnight: true },
        { day: 'Domingo', open: true, start: '20:00', end: '24:00', crossesMidnight: false },
      ],
    };

    assert.deepEqual(getVenueHalfHourSlots(venue, TUESDAY), [
      '18:00',
      '18:30',
      '19:00',
      '19:30',
      '20:00',
      '20:30',
      '21:00',
      '21:30',
    ]);

    // Día cerrado retorna []
    assert.deepEqual(getVenueHalfHourSlots(venue, WEDNESDAY), []);

    // Apertura y cierre con :30
    assert.deepEqual(getVenueHalfHourSlots(venue, '2026-12-03'), [
      '14:30',
      '15:00',
      '15:30',
      '16:00',
      '16:30',
      '17:00',
    ]);

    // Cierre exacto 00:00 genera hasta 23:30 (sin 00:00 ni Opción B 00:30/01:00)
    const fridayWindow = getVenueScheduleWindow(venue, '2026-12-04');
    assert.equal(fridayWindow.crossesMidnight, false);
    assert.deepEqual(fridayWindow.slots, [
      '21:00',
      '21:30',
      '22:00',
      '22:30',
      '23:00',
      '23:30',
    ]);

    // Cierre 24:00 también finaliza exactamente en medianoche
    const sundayWindow = getVenueScheduleWindow(venue, '2026-12-06');
    assert.equal(sundayWindow.crossesMidnight, false);
    assert.equal(sundayWindow.slots[sundayWindow.slots.length - 1], '23:30');

    // Cierre posterior a medianoche (02:00) incluye 00:00..01:30 y no ofrece 02:00
    const saturdayWindow = getVenueScheduleWindow(venue, '2026-12-05');
    assert.equal(saturdayWindow.crossesMidnight, true);
    assert.deepEqual(saturdayWindow.slots, [
      '21:00',
      '21:30',
      '22:00',
      '22:30',
      '23:00',
      '23:30',
      '00:00',
      '00:30',
      '01:00',
      '01:30',
    ]);

    // Fallback canónico compartido sin venue -> 14:00 a 23:30 (20 slots)
    const fallbackSlots = getVenueHalfHourSlots(null, TUESDAY);
    assert.equal(fallbackSlots[0], '14:00');
    assert.equal(fallbackSlots[fallbackSlots.length - 1], '23:30');
    assert.equal(fallbackSlots.length, 20);

    // Horario explícito 08:00 a 00:00 -> 32 slots
    const morningSlots = getVenueHalfHourSlots(
      {
        hours: [{ day: 'Martes', open: true, start: '08:00', end: '00:00' }],
      },
      TUESDAY
    );
    assert.equal(morningSlots[0], '08:00');
    assert.equal(morningSlots[morningSlots.length - 1], '23:30');
    assert.equal(morningSlots.length, 32);

    // Reactividad ante weeklySchedule más reciente y zona horaria distinta
    const updatedVenue: VenueScheduleInput = {
      timeZone: 'Europe/Madrid',
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '22:00' }],
      hoursUpdatedAt: 1000,
      weeklySchedule: {
        martes: { isOpen: true, openTime: '19:00', closeTime: '21:00', crossesMidnight: false },
      },
      scheduleUpdatedAt: 2000,
    };
    const updatedWin = getVenueScheduleWindow(updatedVenue, TUESDAY);
    assert.equal(updatedWin.timeZone, 'Europe/Madrid');
    assert.deepEqual(updatedWin.slots, ['19:00', '19:30', '20:00', '20:30']);
  });

  await t.test('2. Intervalos normales, superpuestos y contiguos respetando cierre', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '21:30', crossesMidnight: false }],
    };
    const slots = getVenueHalfHourSlots(venue, TUESDAY);
    const bookings = [
      {
        id: 'b1',
        courtId: 'c1',
        date: TUESDAY,
        startTime: '19:00',
        endTime: '20:00',
        status: 'confirmado',
      },
    ];

    // Duración 60 min:
    // - 18:00 [18:00, 19:00) contiguo -> disponible
    // - 18:30 [18:30, 19:30) superpuesto -> ocupado
    // - 19:00 [19:00, 20:00) exacto -> ocupado
    // - 19:30 [19:30, 20:30) superpuesto -> ocupado
    // - 20:00 [20:00, 21:00) contiguo -> disponible
    // - 20:30 [20:30, 21:30) cierre exacto -> disponible
    // - 21:00 [21:00, 22:00) excede cierre 21:30 -> rechazado
    const available60 = getAvailableBookingHours({
      allHalfHourSlots: slots,
      durationMinutes: 60,
      date: TUESDAY,
      courtId: 'c1',
      existingBookings: bookings,
      courts: COURTS,
      venue,
    });
    assert.deepEqual(available60, ['18:00', '20:00', '20:30']);

    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c1',
        date: TUESDAY,
        time: '18:00',
        durationMinutes: 60,
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      false
    );
    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c1',
        date: TUESDAY,
        time: '18:30',
        durationMinutes: 60,
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      true
    );
  });

  await t.test('3. Duraciones de 30, 60 y 90 minutos y adaptación al cierre / colisión', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '21:30', crossesMidnight: false }],
    };
    const slots = getVenueHalfHourSlots(venue, TUESDAY);
    const bookings = [
      {
        id: 'b1',
        courtId: 'c2',
        date: TUESDAY,
        startTime: '19:00',
        endTime: '20:00',
        status: 'confirmado',
      },
    ];

    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 30,
        date: TUESDAY,
        courtId: 'c2',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      ['18:00', '18:30', '20:00', '20:30', '21:00']
    );

    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 60,
        date: TUESDAY,
        courtId: 'c2',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      ['18:00', '20:00', '20:30']
    );

    // Con 90 min: 18:00 termina a las 19:30 (colisiona con 19:00-20:00); 20:30 termina 22:00 (excede 21:30)
    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 90,
        date: TUESDAY,
        courtId: 'c2',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      ['20:00']
    );

    // En 18:30 antes de reserva 19:00 -> solo 30 min permitido; 60 y 90 colisionan
    assert.deepEqual(
      getAvailableDurationsForSlot({
        date: TUESDAY,
        time: '18:30',
        courtId: 'c2',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      [
        { duration: 30, available: true },
        { duration: 60, available: false, reason: 'COURT_OCCUPIED' },
        { duration: 90, available: false, reason: 'COURT_OCCUPIED' },
      ]
    );

    // En 21:00 antes del cierre 21:30 -> solo 30 min permitido; 60 y 90 exceden cierre
    assert.deepEqual(
      getAvailableDurationsForSlot({
        date: TUESDAY,
        time: '21:00',
        courtId: 'c2',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      [
        { duration: 30, available: true },
        { duration: 60, available: false, reason: 'EXCEEDS_CLOSING_TIME' },
        { duration: 90, available: false, reason: 'EXCEEDS_CLOSING_TIME' },
      ]
    );
  });

  await t.test('4. Cruce de medianoche: validación estricta contra cierre 02:00 y reservas D+1', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '22:00', end: '02:00', crossesMidnight: true }],
    };
    const slots = getVenueHalfHourSlots(venue, TUESDAY);
    assert.deepEqual(slots, ['22:00', '22:30', '23:00', '23:30', '00:00', '00:30', '01:00', '01:30']);

    // Caso A: Reserva 23:30 a 00:30 (cruza medianoche)
    const crossMidnightBooking = [
      {
        id: 'bm1',
        courtId: 'c2',
        date: TUESDAY,
        startTime: '23:30',
        endTime: '00:30',
        status: 'confirmado',
      },
    ];

    // Para 60 min: 01:30 DEBE rechazarse porque 01:30 + 60 = 02:30 > cierre 02:00
    const availA60 = getAvailableBookingHours({
      allHalfHourSlots: slots,
      durationMinutes: 60,
      date: TUESDAY,
      courtId: 'c2',
      existingBookings: crossMidnightBooking,
      courts: COURTS,
      venue,
    });
    assert.deepEqual(availA60, ['22:00', '22:30', '00:30', '01:00']);

    // Para 30 min: 01:30 SÍ está permitido (termina exactamente a las 02:00)
    const availA30 = getAvailableBookingHours({
      allHalfHourSlots: slots,
      durationMinutes: 30,
      date: TUESDAY,
      courtId: 'c2',
      existingBookings: crossMidnightBooking,
      courts: COURTS,
      venue,
    });
    assert.equal(availA30.includes('01:30'), true);
    assert.deepEqual(
      getAvailableDurationsForSlot({
        date: TUESDAY,
        time: '01:30',
        courtId: 'c2',
        existingBookings: crossMidnightBooking,
        courts: COURTS,
        venue,
      }),
      [
        { duration: 30, available: true },
        { duration: 60, available: false, reason: 'EXCEEDS_CLOSING_TIME' },
        { duration: 90, available: false, reason: 'EXCEEDS_CLOSING_TIME' },
      ]
    );

    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c2',
        date: TUESDAY,
        time: '00:00',
        durationMinutes: 60,
        existingBookings: crossMidnightBooking,
        courts: COURTS,
        venue,
      }),
      true
    );
    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c2',
        date: TUESDAY,
        time: '00:30',
        durationMinutes: 60,
        existingBookings: crossMidnightBooking,
        courts: COURTS,
        venue,
      }),
      false
    );

    // Caso B: Reserva después de medianoche guardada con fecha calendario D+1 (miércoles 00:00-01:00)
    // Debe seguir bloqueando la jornada operativa del martes
    const calendarDPlus1Booking = [
      {
        id: 'bm2',
        courtId: 'c2',
        date: WEDNESDAY,
        startTime: '00:00',
        endTime: '01:00',
        status: 'confirmado',
      },
    ];

    const availB60 = getAvailableBookingHours({
      allHalfHourSlots: slots,
      durationMinutes: 60,
      date: TUESDAY,
      courtId: 'c2',
      existingBookings: calendarDPlus1Booking,
      courts: COURTS,
      venue,
    });
    assert.deepEqual(availB60, ['22:00', '22:30', '23:00', '01:00']);

    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c2',
        date: TUESDAY,
        time: '23:30',
        durationMinutes: 60,
        existingBookings: calendarDPlus1Booking,
        courts: COURTS,
        venue,
      }),
      true
    );
    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c2',
        date: TUESDAY,
        time: '23:00',
        durationMinutes: 60,
        existingBookings: calendarDPlus1Booking,
        courts: COURTS,
        venue,
      }),
      false
    );

    // Caso C: Cierre exacto a medianoche (00:00) -> 23:30 acepta 30 min y rechaza 60/90 min
    const midnightCloseVenue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '20:00', end: '00:00', crossesMidnight: false }],
    };
    const midnightSlots = getVenueHalfHourSlots(midnightCloseVenue, TUESDAY);
    assert.equal(midnightSlots.includes('00:00'), false);
    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: midnightSlots,
        durationMinutes: 60,
        date: TUESDAY,
        courtId: 'c2',
        existingBookings: [],
        courts: COURTS,
        venue: midnightCloseVenue,
      }),
      ['20:00', '20:30', '21:00', '21:30', '22:00', '22:30', '23:00']
    );
    assert.deepEqual(
      getAvailableDurationsForSlot({
        date: TUESDAY,
        time: '23:30',
        courtId: 'c2',
        existingBookings: [],
        courts: COURTS,
        venue: midnightCloseVenue,
      }),
      [
        { duration: 30, available: true },
        { duration: 60, available: false, reason: 'EXCEEDS_CLOSING_TIME' },
        { duration: 90, available: false, reason: 'EXCEEDS_CLOSING_TIME' },
      ]
    );
  });

  await t.test('5. Reservas canceladas no bloquean la cancha', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '22:00' }],
    };
    const slots = ['18:00', '18:30', '19:00'];
    const bookings = [
      {
        id: 'bc1',
        courtId: 'c1',
        date: TUESDAY,
        startTime: '18:00',
        endTime: '19:00',
        status: 'cancelado',
      },
      {
        id: 'bc2',
        courtId: 'c1',
        date: TUESDAY,
        startTime: '19:00',
        endTime: '20:00',
        status: 'cancelled',
      },
    ];

    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 60,
        date: TUESDAY,
        courtId: 'c1',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      slots
    );
    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c1',
        date: TUESDAY,
        time: '18:00',
        durationMinutes: 60,
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      false
    );
  });

  await t.test('6. Edición de una reserva excluye su propia ocupación', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '22:00' }],
    };
    const slots = ['18:00', '18:30', '19:00', '19:30'];
    const bookings = [
      {
        id: 'edit_me',
        courtId: 'c1',
        date: TUESDAY,
        startTime: '18:30',
        endTime: '19:30',
        status: 'confirmado',
      },
    ];

    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 60,
        date: TUESDAY,
        courtId: 'c1',
        excludeBookingId: 'edit_me',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      slots
    );

    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c1',
        date: TUESDAY,
        time: '18:30',
        durationMinutes: 60,
        excludeBookingId: 'edit_me',
        existingBookings: bookings,
        courts: COURTS,
        venue,
      }),
      false
    );
  });

  await t.test('7. Bloqueo mutuo entre canchas (c1 <-> c3)', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '22:00' }],
    };
    const slots = ['18:00', '18:30', '19:00', '19:30'];
    const bookingsOnC3 = [
      {
        id: 'b_c3',
        courtId: 'c3',
        date: TUESDAY,
        startTime: '18:30',
        endTime: '19:30',
        status: 'confirmado',
      },
    ];

    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 60,
        date: TUESDAY,
        courtId: 'c1',
        existingBookings: bookingsOnC3,
        courts: COURTS,
        venue,
      }),
      ['19:30']
    );
    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c1',
        date: TUESDAY,
        time: '18:30',
        durationMinutes: 60,
        existingBookings: bookingsOnC3,
        courts: COURTS,
        venue,
      }),
      true
    );

    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c2',
        date: TUESDAY,
        time: '18:30',
        durationMinutes: 60,
        existingBookings: bookingsOnC3,
        courts: COURTS,
        venue,
      }),
      false
    );
  });

  await t.test('8. Reservas legacy sin endTime respetan durationMinutes y fallback a 60', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '22:00' }],
    };
    const slots = ['18:00', '18:30', '19:00', '19:30', '20:00'];

    const legacy90 = [
      {
        id: 'leg_90',
        courtId: 'c2',
        date: TUESDAY,
        startTime: '18:00',
        durationMinutes: 90,
        status: 'confirmado',
      },
    ];
    assert.deepEqual(resolveBookingInterval(legacy90[0], 480, 1440), {
      startMin: 18 * 60,
      endMin: 19 * 60 + 30,
    });
    assert.equal(resolveBookingTemporalForAgenda(legacy90[0], venue).durationMinutes, 90);
    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c2',
        date: TUESDAY,
        time: '19:00',
        durationMinutes: 60,
        existingBookings: legacy90,
        courts: COURTS,
        venue,
      }),
      true
    );
    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 60,
        date: TUESDAY,
        courtId: 'c2',
        existingBookings: legacy90,
        courts: COURTS,
        venue,
      }),
      ['19:30', '20:00']
    );

    const legacy30 = [
      {
        id: 'leg_30',
        courtId: 'c2',
        date: TUESDAY,
        startTime: '18:00',
        durationMinutes: 30,
        status: 'confirmado',
      },
    ];
    assert.deepEqual(
      getAvailableBookingHours({
        allHalfHourSlots: slots,
        durationMinutes: 60,
        date: TUESDAY,
        courtId: 'c2',
        existingBookings: legacy30,
        courts: COURTS,
        venue,
      }),
      ['18:30', '19:00', '19:30', '20:00']
    );

    const legacyNoDur = [
      {
        id: 'leg_60',
        courtId: 'c2',
        date: TUESDAY,
        startTime: '18:00',
        status: 'confirmado',
      },
    ];
    assert.deepEqual(resolveBookingInterval(legacyNoDur[0], 480, 1440), {
      startMin: 18 * 60,
      endMin: 19 * 60,
    });
    const fallbackTemporal = resolveBookingTemporalForAgenda(legacyNoDur[0], venue);
    assert.equal(fallbackTemporal.valid, true);
    assert.equal(fallbackTemporal.durationMinutes, 60);
    assert.equal(fallbackTemporal.endTime, '19:00');
  });

  await t.test('9. Paridad exacta entre disponibilidad de Agenda y persistencia/locks (Etapa 2)', () => {
    const venue: VenueScheduleInput = {
      hours: [{ day: 'Martes', open: true, start: '22:00', end: '02:00', crossesMidnight: true }],
    };
    const schedule = normalizeComplexSchedule(venue);
    const allSlots = getVenueHalfHourSlots(schedule, TUESDAY);

    for (const dur of [30, 60, 90]) {
      const available = new Set(
        getAvailableBookingHours({
          allHalfHourSlots: allSlots,
          durationMinutes: dur,
          date: TUESDAY,
          courtId: 'c2',
          existingBookings: [],
          courts: COURTS,
          venue: schedule,
        })
      );

      for (const slot of allSlots) {
        const persisted = resolveBookingForPersistence(
          {
            courtId: 'c2',
            date: TUESDAY,
            startTime: slot,
            durationMinutes: dur,
          },
          schedule
        );
        assert.equal(
          persisted.ok,
          available.has(slot),
          `Desacople disponibilidad vs persistencia en ${slot} (${dur}m)`
        );
      }
    }
  });
});
