'use client';
import { LoadingSkeleton } from '@/components/shared/loading-skeleton';
import { DateField } from '@/components/shared/date-field';
import { useToast } from '@/components/ui/toast';
import { MemberCombobox } from '@/components/shared/member-combobox';
import type { MemberLookupItem } from '@gym/contracts';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Plus,
  Users,
  Clock,
  ChevronDown,
  X,
  Calendar,
  Settings2,
  Ban,
  Pencil,
  Check,
  RotateCcw,
  UserCheck,
  UserPlus,
  AlertTriangle,
  Trash2,
} from 'lucide-react';
import {
  AttendanceStatus,
  BookingStatus,
  CLASS_WALK_IN_POLICY,
  ClassBookingSource,
  ScheduleStatus,
  UserRole,
  evaluateClassWalkInWindow,
  type ClassBookingDetail,
  type ClassScheduleBookingSummary,
  type ClassScheduleDetail,
  type GymClassDetail,
  type PaginatedClassesResponse,
  type PaginatedClassSchedulesResponse,
  type TrainerSummary,
} from '@gym/contracts';
import { cn } from '@/lib/utils';
import {
  stableStaffRequestKey,
  type StaffRequestKey,
} from '@/lib/staff-request-key';
import { useAuthStore } from '@/stores/auth-store';
import { DataState, assertDataLoaded } from '@/components/shared/data-state';
import { Dialog, ConfirmDialog } from '@/components/ui/dialog';
import { apiClient, ApiClientError } from '@/services/api-client';

type DayOfWeekKey = 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun';

interface ClassSession {
  id: string;
  classId: string;
  timeRange: string;
  startTimeHm: string;
  startsAtIso: string;
  endsAtIso: string;
  durationMinutes: number;
  title: string;
  coach: string;
  trainerId: string;
  bookedCount: number;
  capacity: number;
  remainingSlots: number;
  status: ScheduleStatus;
  isPast: boolean;
}

interface DayColumn {
  key: DayOfWeekKey;
  day: string;
  fullDayLabel: string;
  date: string;
  fullDate: string;
  isoDate: string;
  isToday: boolean;
  sessions: ReadonlyArray<ClassSession>;
}

const DAY_META: ReadonlyArray<{
  key: DayOfWeekKey;
  label: string;
  fullLabel: string;
}> = [
  { key: 'Mon', label: 'Thứ 2', fullLabel: 'Thứ Hai' },
  { key: 'Tue', label: 'Thứ 3', fullLabel: 'Thứ Ba' },
  { key: 'Wed', label: 'Thứ 4', fullLabel: 'Thứ Tư' },
  { key: 'Thu', label: 'Thứ 5', fullLabel: 'Thứ Năm' },
  { key: 'Fri', label: 'Thứ 6', fullLabel: 'Thứ Sáu' },
  { key: 'Sat', label: 'Thứ 7', fullLabel: 'Thứ Bảy' },
  { key: 'Sun', label: 'Chủ nhật', fullLabel: 'Chủ Nhật' },
];

function toLocalIsoDate(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function computeWeekDays(weekOffset: number): ReadonlyArray<{
  key: DayOfWeekKey;
  day: string;
  fullDayLabel: string;
  date: string;
  fullDate: string;
  isoDate: string;
  isToday: boolean;
}> {
  const now = new Date();
  const todayIso = toLocalIsoDate(now);
  const currentDay = now.getDay();
  const diffToMon = currentDay === 0 ? -6 : 1 - currentDay;
  const monday = new Date(now);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(now.getDate() + diffToMon + weekOffset * 7);

  return DAY_META.map((item, idx) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + idx);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const isoDate = toLocalIsoDate(d);
    return {
      key: item.key,
      day: item.label,
      fullDayLabel: item.fullLabel,
      date: `${dd}/${mm}`,
      fullDate: `${dd}/${mm}/${yyyy}`,
      isoDate,
      isToday: isoDate === todayIso,
    };
  });
}

function calculateEndTimeHm(startTimeHm: string, durationMins: number): string {
  const parts = startTimeHm.split(':');
  const hh = Number(parts[0] ?? 0);
  const mm = Number(parts[1] ?? 0);
  if (Number.isNaN(hh) || Number.isNaN(mm) || durationMins <= 0) {
    return '--:--';
  }
  const totalMinutes = hh * 60 + mm + durationMins;
  const endHh = Math.floor(totalMinutes / 60) % 24;
  const endMm = totalMinutes % 60;
  return `${String(endHh).padStart(2, '0')}:${String(endMm).padStart(2, '0')}`;
}

function getSmartDefaultScheduleDateTime(preferredIsoDate?: string): {
  isoDate: string;
  startTimeHm: string;
} {
  const now = new Date();
  const todayIso = toLocalIsoDate(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const tomorrowIso = toLocalIsoDate(tomorrow);

  if (preferredIsoDate && preferredIsoDate > todayIso) {
    return { isoDate: preferredIsoDate, startTimeHm: '08:00' };
  }

  const nextHour = now.getHours() + 1;
  if (nextHour <= 20) {
    const startHour = Math.max(8, nextHour);
    return {
      isoDate: todayIso,
      startTimeHm: `${String(startHour).padStart(2, '0')}:00`,
    };
  }

  return { isoDate: tomorrowIso, startTimeHm: '08:00' };
}

function formatVietnameseDateDisplay(isoDate: string): string {
  if (!isoDate) return '';
  const dt = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return isoDate;
  return dt.toLocaleDateString('vi-VN', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function computeWeekOffsetForIsoDate(isoDate: string): number {
  const target = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(target.getTime())) return 0;

  const now = new Date();
  const currentDay = now.getDay();
  const diffToCurrentMon = currentDay === 0 ? -6 : 1 - currentDay;
  const currentMonday = new Date(now);
  currentMonday.setHours(0, 0, 0, 0);
  currentMonday.setDate(now.getDate() + diffToCurrentMon);

  const targetDay = target.getDay();
  const diffToTargetMon = targetDay === 0 ? -6 : 1 - targetDay;
  const targetMonday = new Date(target);
  targetMonday.setHours(0, 0, 0, 0);
  targetMonday.setDate(target.getDate() + diffToTargetMon);

  const diffDays = Math.round(
    (targetMonday.getTime() - currentMonday.getTime()) / (1000 * 60 * 60 * 24),
  );
  return Math.round(diffDays / 7);
}

export default function ClassSchedulePage() {
  const user = useAuthStore((s) => s.user);
  const isAdmin = Boolean(user?.roles?.includes(UserRole.ADMIN));
  const isStaff = Boolean(user?.roles?.includes(UserRole.STAFF));
  const canManageSchedule = isAdmin || isStaff;

  const [weekOffset, setWeekOffset] = useState(0);
  const [selectedClassIdFilter, setSelectedClassIdFilter] =
    useState<string>('ALL');
  const [selectedCoachFilter, setSelectedCoachFilter] = useState<string>('ALL');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const { showToast } = useToast();
  const setFeedbackBanner = (
    feedback: { type: 'success' | 'error'; message: string } | null,
  ) => {
    if (feedback) showToast(feedback.message, feedback.type);
  };

  const [classTemplates, setClassTemplates] = useState<
    ReadonlyArray<GymClassDetail>
  >([]);
  const [eligibleClassTrainers, setEligibleClassTrainers] = useState<
    ReadonlyArray<TrainerSummary>
  >([]);
  const [trainerOptions, setTrainerOptions] = useState<
    ReadonlyArray<TrainerSummary>
  >([]);
  const [scheduleColumns, setScheduleColumns] = useState<
    ReadonlyArray<DayColumn>
  >(() =>
    computeWeekDays(0).map((d) => ({
      ...d,
      sessions: [],
    })),
  );

  // Modal 1: Add / Edit / Inspect Class Schedule Session
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(
    null,
  );
  const [editingBookedCount, setEditingBookedCount] = useState<number>(0);
  const [modalTab, setModalTab] = useState<'FORM' | 'ROSTER'>('FORM');
  const [modalError, setModalError] = useState<string | null>(null);
  const [isSubmittingSchedule, setIsSubmittingSchedule] = useState(false);

  const [formClassId, setFormClassId] = useState('');
  const [formTrainerId, setFormTrainerId] = useState('');
  const [formDate, setFormDate] = useState(() => toLocalIsoDate(new Date()));
  const [formStartTime, setFormStartTime] = useState('08:00');
  const [formDurationMinutes, setFormDurationMinutes] = useState('60');
  const [formCapacity, setFormCapacity] = useState('20');
  const [confirmCancelSchedule, setConfirmCancelSchedule] = useState(false);
  const [cancelReason, setCancelReason] = useState('');

  // Roster inside Modal 1
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterItems, setRosterItems] = useState<
    ReadonlyArray<ClassScheduleBookingSummary>
  >([]);
  const [editingSessionWindow, setEditingSessionWindow] = useState<{
    startsAtIso: string;
    endsAtIso: string;
    capacity: number;
    status: ScheduleStatus;
  } | null>(null);
  const [walkInMember, setWalkInMember] = useState<MemberLookupItem | null>(
    null,
  );
  const walkInMemberId = walkInMember?.id ?? '';
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!scheduleModalOpen) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setClock(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [scheduleModalOpen]);
  const [walkInSubmitting, setWalkInSubmitting] = useState(false);
  const [rosterActionBusyId, setRosterActionBusyId] = useState<string | null>(
    null,
  );
  const [rosterFeedback, setRosterFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const walkInRequestKeyRef = useRef<StaffRequestKey | null>(null);
  const cancelScheduleRequestKeyRef = useRef<StaffRequestKey | null>(null);

  // Modal 2: Manage Class Types (Admin)
  const [classTypesModalOpen, setClassTypesModalOpen] = useState(false);
  const [deletingClass, setDeletingClass] = useState<GymClassDetail | null>(
    null,
  );
  const [classDeleteBusy, setClassDeleteBusy] = useState(false);
  const classDeleteBusyRef = useRef(false);
  const [newClassName, setNewClassName] = useState('');
  const [newClassDesc, setNewClassDesc] = useState('');
  const [classModalError, setClassModalError] = useState<string | null>(null);
  const [isSubmittingClass, setIsSubmittingClass] = useState(false);
  const [editingClassId, setEditingClassId] = useState<string | null>(null);
  const [editClassName, setEditClassName] = useState('');
  const [editClassDesc, setEditClassDesc] = useState('');
  const hasLoadedRef = useRef(false);

  const loadScheduleData = useCallback(async () => {
    if (!hasLoadedRef.current) {
      setLoading(true);
    }
    setLoadError('');
    const weekCols = computeWeekDays(weekOffset);
    const firstDayIso = weekCols[0]?.isoDate;
    const lastDayIso = weekCols[weekCols.length - 1]?.isoDate;

    const fromIso = firstDayIso
      ? new Date(`${firstDayIso}T00:00:00`).toISOString()
      : '';
    const toIso = lastDayIso
      ? new Date(`${lastDayIso}T23:59:59.999`).toISOString()
      : '';
    const scheduleQuery =
      fromIso && toIso
        ? `/class-schedules?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&limit=100`
        : '/class-schedules?limit=100';

    try {
      const [classesRes, schedulesRes, trainersRes] = await Promise.allSettled([
        apiClient<PaginatedClassesResponse>('/classes?limit=100'),
        apiClient<PaginatedClassSchedulesResponse>(scheduleQuery),
        apiClient<TrainerSummary[]>('/trainers?service=CLASS'),
      ]);

      assertDataLoaded([classesRes, schedulesRes]);

      if (classesRes.status === 'fulfilled') {
        const list = classesRes.value.data;
        setClassTemplates(list);
        const firstActive = list.find((c) => c.isActive) ?? list[0];
        if (firstActive) {
          setFormClassId((prev) => prev || firstActive.id);
        }
      }

      const eligibleList =
        trainersRes.status === 'fulfilled' ? trainersRes.value : [];
      setEligibleClassTrainers(eligibleList);

      const trainerMap = new Map<string, TrainerSummary>();
      for (const t of eligibleList) {
        trainerMap.set(t.id, t);
      }

      if (schedulesRes.status === 'fulfilled') {
        for (const sch of schedulesRes.value.data) {
          if (sch.trainerId && !trainerMap.has(sch.trainerId)) {
            trainerMap.set(sch.trainerId, {
              id: sch.trainerId,
              fullName: sch.trainerName,
              specialization: null,
              specialties: [],
              canTeachClasses: false,
              canCoachPt: false,
            });
          }
        }
      }

      setTrainerOptions(Array.from(trainerMap.values()));

      if (schedulesRes.status === 'fulfilled') {
        const grouped: Record<DayOfWeekKey, ClassSession[]> = {
          Mon: [],
          Tue: [],
          Wed: [],
          Thu: [],
          Fri: [],
          Sat: [],
          Sun: [],
        };

        const dateToKey = new Map<string, DayOfWeekKey>();
        for (const col of weekCols) {
          dateToKey.set(col.isoDate, col.key);
        }

        const nowMs = Date.now();
        const activeSchedules = schedulesRes.value.data.filter(
          (sch) => sch.status !== ScheduleStatus.CANCELLED,
        );

        for (const sch of activeSchedules) {
          const startDt = new Date(sch.startsAt);
          const endDt = new Date(sch.endsAt);
          if (Number.isNaN(startDt.getTime())) continue;

          const startIsoDate = toLocalIsoDate(startDt);
          const matchedKey = dateToKey.get(startIsoDate);
          if (!matchedKey) continue;

          const startHh = String(startDt.getHours()).padStart(2, '0');
          const startMm = String(startDt.getMinutes()).padStart(2, '0');
          const startTimeHm = `${startHh}:${startMm}`;

          const endStr = Number.isNaN(endDt.getTime())
            ? ''
            : ` - ${String(endDt.getHours()).padStart(2, '0')}:${String(endDt.getMinutes()).padStart(2, '0')}`;

          const durationMinutes =
            !Number.isNaN(endDt.getTime()) &&
            endDt.getTime() > startDt.getTime()
              ? Math.round((endDt.getTime() - startDt.getTime()) / 60000)
              : 60;

          const isPast =
            sch.status === ScheduleStatus.COMPLETED ||
            (!Number.isNaN(endDt.getTime())
              ? endDt.getTime() < nowMs
              : startDt.getTime() < nowMs);

          grouped[matchedKey].push({
            id: sch.id,
            classId: sch.classId,
            timeRange: `${startTimeHm}${endStr}`,
            startTimeHm,
            startsAtIso: sch.startsAt,
            endsAtIso: sch.endsAt,
            durationMinutes,
            title: sch.className,
            coach: sch.trainerName,
            trainerId: sch.trainerId,
            bookedCount: sch.bookedCount,
            capacity: sch.capacity,
            remainingSlots: sch.remainingSlots,
            status: sch.status,
            isPast,
          });
        }

        for (const key of Object.keys(grouped) as DayOfWeekKey[]) {
          grouped[key].sort((a, b) =>
            a.startsAtIso.localeCompare(b.startsAtIso),
          );
        }

        setScheduleColumns(
          weekCols.map((col) => ({
            ...col,
            sessions: grouped[col.key],
          })),
        );
      } else {
        setScheduleColumns(
          weekCols.map((col) => ({
            ...col,
            sessions: [],
          })),
        );
      }
      hasLoadedRef.current = true;
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Không thể kết nối máy chủ để tải lịch lớp nhóm.',
      );
    } finally {
      setLoading(false);
    }
  }, [weekOffset]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadScheduleData();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadScheduleData]);

  const loadSessionRoster = useCallback(async (scheduleId: string) => {
    setRosterLoading(true);
    try {
      const list = await apiClient<ClassScheduleBookingSummary[]>(
        `/class-schedules/${scheduleId}/bookings`,
        { skipCache: true },
      );
      const safeList = Array.isArray(list) ? list : [];
      setRosterItems(safeList);
      const activeCount = safeList.filter(
        (item) =>
          item.status === BookingStatus.BOOKED ||
          item.status === BookingStatus.COMPLETED ||
          item.status === BookingStatus.NO_SHOW,
      ).length;
      setEditingBookedCount(activeCount);
    } catch {
      setRosterItems([]);
    } finally {
      setRosterLoading(false);
    }
  }, []);

  const openCreateSessionModal = (preferredIsoDate?: string) => {
    setEditingScheduleId(null);
    setEditingBookedCount(0);
    setEditingSessionWindow(null);
    setConfirmCancelSchedule(false);
    setCancelReason('');
    cancelScheduleRequestKeyRef.current = null;
    walkInRequestKeyRef.current = null;
    setWalkInMember(null);
    setRosterFeedback(null);
    setModalError(null);
    setModalTab('FORM');
    setRosterItems([]);

    const defaults = getSmartDefaultScheduleDateTime(preferredIsoDate);
    setFormDate(defaults.isoDate);
    setFormStartTime(defaults.startTimeHm);

    const firstActiveClass =
      classTemplates.find((c) => c.isActive) ?? classTemplates[0];
    if (firstActiveClass) {
      setFormClassId(firstActiveClass.id);
    }
    setFormTrainerId('');
    setFormDurationMinutes('60');
    setFormCapacity('20');
    setScheduleModalOpen(true);
  };

  const openInspectOrEditSessionModal = (
    session: ClassSession,
    isoDate: string,
  ) => {
    setEditingScheduleId(session.id);
    setEditingBookedCount(session.bookedCount);
    setEditingSessionWindow({
      startsAtIso: session.startsAtIso,
      endsAtIso: session.endsAtIso,
      capacity: session.capacity,
      status: session.status,
    });
    setConfirmCancelSchedule(false);
    setCancelReason('');
    cancelScheduleRequestKeyRef.current = null;
    walkInRequestKeyRef.current = null;
    setWalkInMember(null);
    setRosterFeedback(null);
    setModalError(null);
    setModalTab(canManageSchedule ? 'FORM' : 'ROSTER');

    setFormClassId(session.classId);
    setFormTrainerId(session.trainerId || '');
    setFormDate(isoDate);
    setFormStartTime(session.startTimeHm || '08:00');
    setFormDurationMinutes(String(session.durationMinutes || 60));
    setFormCapacity(String(session.capacity));
    setScheduleModalOpen(true);

    void loadSessionRoster(session.id);
  };

  const handleSaveScheduleSession = async () => {
    setModalError(null);
    if (!formDate || !formClassId || !formTrainerId) {
      setModalError(
        'Vui lòng chọn đầy đủ bộ môn, huấn luyện viên và ngày học.',
      );
      return;
    }

    const durationMins = Number(formDurationMinutes);
    if (Number.isNaN(durationMins) || durationMins < 30 || durationMins > 180) {
      setModalError('Thời lượng mỗi ca học nhóm phải từ 30 đến 180 phút.');
      return;
    }

    const capacityNum = Number(formCapacity);
    if (Number.isNaN(capacityNum) || capacityNum < 1) {
      setModalError('Sức chứa lớp học phải lớn hơn 0.');
      return;
    }

    if (editingScheduleId && capacityNum < editingBookedCount) {
      setModalError(
        `Không thể giảm sức chứa xuống thấp hơn số học viên đã đặt chỗ hiện tại.`,
      );
      return;
    }

    const startsAtDate = new Date(`${formDate}T${formStartTime}:00`);
    if (Number.isNaN(startsAtDate.getTime())) {
      setModalError('Ngày hoặc giờ bắt đầu không hợp lệ.');
      return;
    }

    if (!editingScheduleId && startsAtDate.getTime() <= Date.now()) {
      setModalError(
        'Thời gian bắt đầu ca học phải lớn hơn thời điểm hiện tại.',
      );
      return;
    }

    const endsAtDate = new Date(
      startsAtDate.getTime() + durationMins * 60 * 1000,
    );

    setIsSubmittingSchedule(true);
    try {
      if (editingScheduleId) {
        await apiClient.patch<ClassScheduleDetail>(
          `/class-schedules/${editingScheduleId}`,
          {
            trainerId: formTrainerId,
            startsAt: startsAtDate.toISOString(),
            endsAt: endsAtDate.toISOString(),
            capacity: capacityNum,
          },
        );
      } else {
        await apiClient.post<ClassScheduleDetail>('/class-schedules', {
          classId: formClassId,
          trainerId: formTrainerId,
          startsAt: startsAtDate.toISOString(),
          endsAt: endsAtDate.toISOString(),
          capacity: capacityNum,
        });
      }

      const selectedClass = classTemplates.find((c) => c.id === formClassId);
      const formattedDate = formatVietnameseDateDisplay(formDate);
      setScheduleModalOpen(false);
      setEditingScheduleId(null);
      setFeedbackBanner({
        type: 'success',
        message: editingScheduleId
          ? `Đã cập nhật lịch lớp ${selectedClass?.name ?? ''} vào ${formattedDate} lúc ${formStartTime}.`
          : `Đã xếp lịch lớp ${selectedClass?.name ?? ''} vào ${formattedDate} lúc ${formStartTime}.`,
      });

      const targetOffset = computeWeekOffsetForIsoDate(formDate);
      if (targetOffset !== weekOffset) {
        setWeekOffset(targetOffset);
      } else {
        await loadScheduleData();
      }
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : 'Không thể lưu lịch lớp học (có thể trùng ca dạy của HLV).';
      setModalError(msg);
    } finally {
      setIsSubmittingSchedule(false);
    }
  };

  const handleCancelScheduleSession = async (
    scheduleId: string,
    title: string,
  ) => {
    setModalError(null);
    setIsSubmittingSchedule(true);
    const trimmedReason = cancelReason.trim();
    const operationKey = stableStaffRequestKey(cancelScheduleRequestKeyRef, {
      scheduleId,
      reason: trimmedReason,
    });
    try {
      await apiClient.post(`/class-schedules/${scheduleId}/cancel`, {
        ...(trimmedReason ? { reason: trimmedReason } : {}),
        operationKey,
      });
      cancelScheduleRequestKeyRef.current = null;
      setConfirmCancelSchedule(false);
      setCancelReason('');
      setScheduleModalOpen(false);
      setEditingScheduleId(null);
      setFeedbackBanner({
        type: 'success',
        message: `Đã huỷ ca học "${title}" và tự động hoàn lượt giữ cho các hội viên đủ điều kiện.`,
      });
      await loadScheduleData();
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.message : 'Không thể huỷ ca học.';
      setModalError(msg);
    } finally {
      setIsSubmittingSchedule(false);
    }
  };

  const handleDeskWalkInSubmit = async () => {
    if (!editingScheduleId || !walkInMemberId || walkInSubmitting) return;
    setRosterFeedback(null);
    setWalkInSubmitting(true);
    const operationKey = stableStaffRequestKey(walkInRequestKeyRef, {
      scheduleId: editingScheduleId,
      memberId: walkInMemberId,
    });
    try {
      const recorded = await apiClient.post<ClassBookingDetail>(
        '/class-bookings/walk-in',
        {
          scheduleId: editingScheduleId,
          memberId: walkInMemberId,
          operationKey,
        },
      );
      walkInRequestKeyRef.current = null;
      setWalkInMember(null);
      showToast(
        `Đã nhận khách trực tiếp và điểm danh có mặt cho ${recorded.memberFullName}.`,
        'success',
      );
      await Promise.all([
        loadSessionRoster(editingScheduleId),
        loadScheduleData(),
      ]);
    } catch (err) {
      setRosterFeedback({
        type: 'error',
        message:
          err instanceof ApiClientError
            ? err.message
            : 'Không thể nhận khách trực tiếp lúc này.',
      });
    } finally {
      setWalkInSubmitting(false);
    }
  };

  const handleMarkRosterAttendance = async (
    bookingId: string,
    attendance: 'PRESENT' | 'ABSENT',
  ) => {
    if (!editingScheduleId || rosterActionBusyId) return;
    setRosterFeedback(null);
    setRosterActionBusyId(bookingId);
    try {
      await apiClient.post(`/class-bookings/${bookingId}/attendance`, {
        attendance,
      });
      showToast(
        attendance === 'PRESENT'
          ? 'Đã điểm danh có mặt cho hội viên.'
          : 'Đã đánh dấu vắng mặt cho hội viên.',
        'success',
      );
      await Promise.all([
        loadSessionRoster(editingScheduleId),
        loadScheduleData(),
      ]);
    } catch (err) {
      setRosterFeedback({
        type: 'error',
        message:
          err instanceof ApiClientError
            ? err.message
            : 'Không thể cập nhật điểm danh lúc này.',
      });
    } finally {
      setRosterActionBusyId(null);
    }
  };

  const handleCreateClassTemplate = async () => {
    if (!newClassName.trim()) {
      setClassModalError('Vui lòng nhập tên bộ môn lớp nhóm.');
      return;
    }
    setClassModalError(null);
    setIsSubmittingClass(true);
    try {
      const created = await apiClient.post<GymClassDetail>('/classes', {
        name: newClassName.trim(),
        description:
          newClassDesc.trim() || 'Lớp huấn luyện nhóm tiêu chuẩn tại phòng tập',
      });
      setNewClassName('');
      setNewClassDesc('');
      setFormClassId(created.id);
      setFeedbackBanner({
        type: 'success',
        message: `Đã tạo bộ môn mới: ${created.name}.`,
      });
      await loadScheduleData();
    } catch (err) {
      setClassModalError(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể tạo bộ môn mới.',
      );
    } finally {
      setIsSubmittingClass(false);
    }
  };

  const startEditClassTemplate = (cls: GymClassDetail) => {
    setEditingClassId(cls.id);
    setEditClassName(cls.name);
    setEditClassDesc(cls.description ?? '');
    setClassModalError(null);
  };

  const handleSaveClassTemplateEdit = async (classId: string) => {
    if (!editClassName.trim()) {
      setClassModalError('Tên bộ môn không được để trống.');
      return;
    }
    setClassModalError(null);
    setIsSubmittingClass(true);
    try {
      await apiClient.patch<GymClassDetail>(`/classes/${classId}`, {
        name: editClassName.trim(),
        description: editClassDesc.trim() || undefined,
      });
      setEditingClassId(null);
      await loadScheduleData();
    } catch (err) {
      setClassModalError(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể cập nhật thông tin bộ môn.',
      );
    } finally {
      setIsSubmittingClass(false);
    }
  };

  const handleToggleClassTemplateStatus = async (cls: GymClassDetail) => {
    setClassModalError(null);
    try {
      await apiClient.patch<GymClassDetail>(`/classes/${cls.id}/status`, {
        isActive: !cls.isActive,
      });
      await loadScheduleData();
    } catch (err) {
      setClassModalError(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể cập nhật trạng thái bộ môn.',
      );
    }
  };

  const handleDeleteClassTemplate = async () => {
    if (!deletingClass || classDeleteBusyRef.current) return;
    classDeleteBusyRef.current = true;
    setClassDeleteBusy(true);
    try {
      await apiClient.delete('/classes/' + deletingClass.id);
      showToast('Đã xóa bộ môn ' + deletingClass.name + '.');
      setDeletingClass(null);
      await loadScheduleData();
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : 'Không thể xóa bộ môn.',
        'error',
      );
    } finally {
      classDeleteBusyRef.current = false;
      setClassDeleteBusy(false);
    }
  };

  const filteredColumns = useMemo(() => {
    return scheduleColumns.map((col) => ({
      ...col,
      sessions: col.sessions.filter((s) => {
        const matchClass =
          selectedClassIdFilter === 'ALL' ||
          s.classId === selectedClassIdFilter;
        const matchCoach =
          selectedCoachFilter === 'ALL' || s.trainerId === selectedCoachFilter;
        return matchClass && matchCoach;
      }),
    }));
  }, [scheduleColumns, selectedClassIdFilter, selectedCoachFilter]);

  const firstDay = scheduleColumns[0]?.date ?? '';
  const lastDay = scheduleColumns[scheduleColumns.length - 1]?.fullDate ?? '';
  const hasActiveFilter =
    selectedClassIdFilter !== 'ALL' || selectedCoachFilter !== 'ALL';

  const todayIso = useMemo(() => toLocalIsoDate(new Date()), []);
  const selectedFormClass = useMemo(
    () => classTemplates.find((c) => c.id === formClassId),
    [classTemplates, formClassId],
  );
  const selectedDateDisplay = useMemo(
    () => formatVietnameseDateDisplay(formDate),
    [formDate],
  );
  const previewEndTimeHm = useMemo(
    () => calculateEndTimeHm(formStartTime, Number(formDurationMinutes) || 0),
    [formStartTime, formDurationMinutes],
  );
  const modalTrainerOptions = useMemo(
    () =>
      eligibleClassTrainers.filter((t) =>
        t.qualifiedClasses?.some((c) => c.id === formClassId && c.isActive),
      ),
    [eligibleClassTrainers, formClassId],
  );
  const historicalTrainer =
    editingScheduleId &&
    formTrainerId &&
    !modalTrainerOptions.some((t) => t.id === formTrainerId)
      ? trainerOptions.find((t) => t.id === formTrainerId)
      : undefined;

  return (
    <div className="space-y-5">
      {/* Page Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold uppercase tracking-tight text-foreground">
            Lịch lớp nhóm
          </h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Thời khóa biểu lớp tập nhóm theo tuần, phân công huấn luyện viên và
            quản lý sĩ số từng ca.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                setClassModalError(null);
                setEditingClassId(null);
                setClassTypesModalOpen(true);
              }}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-line-tint/[0.08] bg-surface px-3.5 text-[13px] font-semibold text-secondary-foreground transition-colors hover:border-line-tint/[0.16] hover:text-foreground"
            >
              <Settings2 className="h-4 w-4 text-muted-foreground" />
              Danh mục bộ môn
            </button>
          )}
          {canManageSchedule && (
            <button
              type="button"
              onClick={() => openCreateSessionModal()}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground transition-all hover:bg-primary-hover active:scale-[0.98]"
            >
              <Plus className="h-4 w-4 stroke-[2.2]" />
              Thêm ca học
            </button>
          )}
        </div>
      </div>

      {/* Clean Toolbar: Week Switcher + Filters */}
      <div className="flex flex-col gap-3 rounded-2xl border border-line-tint/[0.06] bg-surface p-3.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-xl border border-line-tint/[0.06] bg-input-surface p-1">
            <button
              type="button"
              onClick={() => setWeekOffset((w) => w - 1)}
              className="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
              Tuần trước
            </button>
            <span className="inline-flex items-center gap-1.5 px-3 text-[13px] font-semibold tabular-nums text-foreground">
              <Calendar className="h-3.5 w-3.5 text-primary" />
              {firstDay} – {lastDay}
            </span>
            <button
              type="button"
              onClick={() => setWeekOffset((w) => w + 1)}
              className="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
            >
              Tuần sau
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          {weekOffset !== 0 && (
            <button
              type="button"
              onClick={() => setWeekOffset(0)}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-primary/30 bg-primary/10 px-3 text-[12px] font-semibold text-primary transition-colors hover:bg-primary/20"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Tuần này
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative">
            <select
              value={selectedClassIdFilter}
              onChange={(e) => setSelectedClassIdFilter(e.target.value)}
              className="h-9 appearance-none rounded-xl border border-line-tint/[0.06] bg-muted pl-3.5 pr-9 text-[13px] font-medium text-secondary-foreground transition-colors hover:border-line-tint/[0.12] focus:border-primary focus:outline-none"
            >
              <option
                value="ALL"
                className="bg-surface text-secondary-foreground"
              >
                Bộ môn: Tất cả
              </option>
              {classTemplates.map((cls) => (
                <option
                  key={cls.id}
                  value={cls.id}
                  className="bg-surface text-secondary-foreground"
                >
                  {cls.name}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground" />
          </div>

          <div className="relative">
            <select
              value={selectedCoachFilter}
              onChange={(e) => setSelectedCoachFilter(e.target.value)}
              className="h-9 appearance-none rounded-xl border border-line-tint/[0.06] bg-muted pl-3.5 pr-9 text-[13px] font-medium text-secondary-foreground transition-colors hover:border-line-tint/[0.12] focus:border-primary focus:outline-none"
            >
              <option
                value="ALL"
                className="bg-surface text-secondary-foreground"
              >
                Huấn luyện viên: Tất cả
              </option>
              {trainerOptions.map((t) => (
                <option
                  key={t.id}
                  value={t.id}
                  className="bg-surface text-secondary-foreground"
                >
                  {t.fullName}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground" />
          </div>

          {hasActiveFilter && (
            <button
              type="button"
              onClick={() => {
                setSelectedClassIdFilter('ALL');
                setSelectedCoachFilter('ALL');
              }}
              className="inline-flex h-9 items-center gap-1 rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[12px] font-medium text-secondary-foreground transition-colors hover:border-line-tint/[0.16] hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
              Xoá lọc
            </button>
          )}
        </div>
      </div>

      {/* 7-Column Weekly Grid */}
      <DataState
        loading={loading}
        error={loadError}
        variant="schedule"
        onRetry={() => void loadScheduleData()}
      />

      {!loading && !loadError && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
          {filteredColumns.map((col) => (
            <div key={col.key} className="flex flex-col space-y-2.5">
              {/* Day Column Header */}
              <div
                className={cn(
                  'flex items-center justify-between rounded-xl border px-3.5 py-2.5',
                  col.isToday
                    ? 'border-primary/50 bg-primary/[0.08]'
                    : 'border-line-tint/[0.06] bg-surface',
                )}
              >
                <span
                  className={cn(
                    'text-[13px] font-bold',
                    col.isToday ? 'text-primary' : 'text-foreground',
                  )}
                >
                  {col.day}
                </span>
                <span
                  className={cn(
                    'text-[12px] font-medium tabular-nums',
                    col.isToday ? 'text-primary' : 'text-muted-foreground',
                  )}
                >
                  {col.date}
                </span>
              </div>

              {/* Sessions Stack */}
              <div className="flex-1 space-y-2.5">
                {col.sessions.map((session) => {
                  const isFull = session.bookedCount >= session.capacity;

                  return (
                    <div
                      key={session.id}
                      role="button"
                      tabIndex={0}
                      onClick={() =>
                        openInspectOrEditSessionModal(session, col.isoDate)
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openInspectOrEditSessionModal(session, col.isoDate);
                        }
                      }}
                      className={cn(
                        'group cursor-pointer rounded-2xl border border-line-tint/[0.06] bg-surface p-3.5 transition-all hover:border-primary/50',
                        session.isPast && 'opacity-60 hover:opacity-100',
                      )}
                    >
                      <div className="inline-flex items-center gap-1.5 rounded-md bg-foreground/[0.05] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-secondary-foreground">
                        <Clock className="h-3 w-3 text-primary" />
                        {session.timeRange}
                      </div>

                      <h3 className="mt-2.5 text-[14px] font-bold leading-snug text-foreground transition-colors group-hover:text-primary">
                        {session.title}
                      </h3>

                      <p className="mt-1 truncate text-[12px] text-muted-foreground">
                        HLV: {session.coach}
                      </p>

                      <div className="mt-3 flex items-center justify-between border-t border-line-tint/[0.05] pt-2.5 text-[12px] tabular-nums">
                        <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
                          <Users className="h-3.5 w-3.5" />
                          {session.bookedCount}/{session.capacity}
                        </span>
                        {isFull && (
                          <span className="text-[11px] font-semibold text-primary">
                            Đầy chỗ
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}

                {col.sessions.length === 0 && (
                  <div
                    role={
                      canManageSchedule && col.isoDate >= todayIso
                        ? 'button'
                        : undefined
                    }
                    tabIndex={
                      canManageSchedule && col.isoDate >= todayIso
                        ? 0
                        : undefined
                    }
                    onClick={() => {
                      if (canManageSchedule && col.isoDate >= todayIso) {
                        openCreateSessionModal(col.isoDate);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (
                        canManageSchedule &&
                        col.isoDate >= todayIso &&
                        (e.key === 'Enter' || e.key === ' ')
                      ) {
                        e.preventDefault();
                        openCreateSessionModal(col.isoDate);
                      }
                    }}
                    className={cn(
                      'flex min-h-[120px] items-center justify-center rounded-2xl border border-dashed border-line-tint/[0.06] bg-surface/30 p-4 text-center text-[12px] text-subtle-foreground',
                      canManageSchedule &&
                        col.isoDate >= todayIso &&
                        'cursor-pointer transition-colors hover:border-line-tint/[0.14] hover:text-secondary-foreground',
                    )}
                  >
                    Trống lịch
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Modal 1: Add / Edit / Inspect Class Schedule Session */}
      <Dialog
        open={scheduleModalOpen}
        onClose={() => {
          if (!isSubmittingSchedule) {
            setScheduleModalOpen(false);
          }
        }}
        title={
          editingScheduleId
            ? canManageSchedule
              ? 'Cập nhật ca học'
              : 'Chi tiết ca học'
            : 'Xếp lịch ca học'
        }
        description={
          editingScheduleId
            ? canManageSchedule
              ? 'Điều chỉnh huấn luyện viên, khung giờ hoặc xem danh sách hội viên đăng ký.'
              : 'Xem hội viên đã đăng ký trong ca bạn phụ trách.'
            : 'Chọn bộ môn, huấn luyện viên, khung giờ và sức chứa lớp học.'
        }
        maxWidthClassName="max-w-lg"
      >
        <div className="mt-4 space-y-4">
          {editingScheduleId && canManageSchedule && (
            <div className="grid grid-cols-2 rounded-xl border border-line-tint/[0.06] bg-input-surface p-1">
              <button
                type="button"
                onClick={() => setModalTab('FORM')}
                className={cn(
                  'h-8 rounded-lg text-[12px] font-semibold transition-colors',
                  modalTab === 'FORM'
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                Thông tin ca học
              </button>
              <button
                type="button"
                onClick={() => setModalTab('ROSTER')}
                className={cn(
                  'h-8 rounded-lg text-[12px] font-semibold transition-colors',
                  modalTab === 'ROSTER'
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                Danh sách học viên
              </button>
            </div>
          )}

          {modalError && (
            <div className="flex items-start gap-2.5 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-[13px] text-status-danger">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-danger" />
              <span>{modalError}</span>
            </div>
          )}

          {/* TAB 1: Form */}
          {(!editingScheduleId || modalTab === 'FORM') && canManageSchedule && (
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-[13px] font-medium text-secondary-foreground">
                  Bộ môn lớp nhóm
                </label>
                <div className="relative">
                  <select
                    value={formClassId}
                    disabled={Boolean(editingScheduleId)}
                    onChange={(e) => {
                      setFormClassId(e.target.value);
                      setFormTrainerId('');
                    }}
                    className="h-10 w-full appearance-none rounded-xl border border-line-tint/[0.08] bg-muted pl-3.5 pr-9 text-[13px] text-foreground transition-colors focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {classTemplates
                      .filter((c) => c.isActive || c.id === formClassId)
                      .map((cls) => (
                        <option
                          key={cls.id}
                          value={cls.id}
                          className="bg-surface text-foreground"
                        >
                          {cls.name}
                        </option>
                      ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle-foreground" />
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-[13px] font-medium text-secondary-foreground">
                  Huấn luyện viên
                </label>
                <div className="relative">
                  <select
                    value={formTrainerId}
                    onChange={(e) => setFormTrainerId(e.target.value)}
                    className="h-10 w-full appearance-none rounded-xl border border-line-tint/[0.08] bg-muted pl-3.5 pr-9 text-[13px] text-foreground transition-colors focus:border-primary focus:outline-none"
                  >
                    {historicalTrainer && (
                      <option value={historicalTrainer.id} disabled>
                        {historicalTrainer.fullName} (Cần cập nhật bộ môn)
                      </option>
                    )}
                    <option value="">Chọn HLV phụ trách bộ môn</option>
                    {modalTrainerOptions.length === 0 ? (
                      <option
                        value=""
                        className="bg-surface text-muted-foreground"
                      >
                        Chưa có HLV được phân bộ môn này
                      </option>
                    ) : (
                      modalTrainerOptions.map((t) => (
                        <option
                          key={t.id}
                          value={t.id}
                          className="bg-surface text-foreground"
                        >
                          {t.specialties.length > 0
                            ? `${t.fullName} — ${t.specialties.join(', ')}`
                            : t.fullName}
                        </option>
                      ))
                    )}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle-foreground" />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1.5 block text-[13px] font-medium text-secondary-foreground">
                    Ngày học
                  </label>
                  <DateField
                    min={editingScheduleId ? undefined : todayIso}
                    value={formDate}
                    onChange={(e) => setFormDate(e.target.value)}
                    className="h-10 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3.5 text-[13px] tabular-nums text-foreground transition-colors focus:border-primary focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-[13px] font-medium text-secondary-foreground">
                    Giờ bắt đầu
                  </label>
                  <input
                    type="time"
                    value={formStartTime}
                    onChange={(e) => setFormStartTime(e.target.value)}
                    className="h-10 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3.5 text-[13px] tabular-nums text-foreground transition-colors focus:border-primary focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1.5 block text-[13px] font-medium text-secondary-foreground">
                    Thời lượng phút
                  </label>
                  <input
                    type="number"
                    min={30}
                    max={180}
                    step={15}
                    value={formDurationMinutes}
                    onChange={(e) => setFormDurationMinutes(e.target.value)}
                    className="h-10 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3.5 text-[13px] tabular-nums text-foreground transition-colors focus:border-primary focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-[13px] font-medium text-secondary-foreground">
                    Sức chứa tối đa
                  </label>
                  <input
                    type="number"
                    min={Math.max(1, editingBookedCount)}
                    max={100}
                    value={formCapacity}
                    onChange={(e) => setFormCapacity(e.target.value)}
                    className="h-10 w-full rounded-xl border border-line-tint/[0.08] bg-muted px-3.5 text-[13px] tabular-nums text-foreground transition-colors focus:border-primary focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between rounded-xl border border-line-tint/[0.06] bg-muted px-3.5 py-2 text-[12px] text-muted-foreground">
                <span className="capitalize">{selectedDateDisplay}</span>
                <span className="font-semibold tabular-nums text-foreground">
                  {formStartTime} – {previewEndTimeHm}
                </span>
              </div>

              {editingScheduleId && confirmCancelSchedule && (
                <div className="space-y-2.5 rounded-xl border border-red-500/30 bg-red-500/10 p-3.5">
                  <p className="text-[12px] font-semibold text-status-danger">
                    Xác nhận huỷ ca học này và hoàn lại lượt đặt chỗ cho hội
                    viên?
                  </p>
                  <input
                    type="text"
                    value={cancelReason}
                    onChange={(e) => {
                      cancelScheduleRequestKeyRef.current = null;
                      setCancelReason(e.target.value);
                    }}
                    placeholder="Lý do huỷ ca học..."
                    className="h-9 w-full rounded-lg border border-red-500/30 bg-surface px-3 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-red-400 focus:outline-none"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={isSubmittingSchedule}
                      onClick={() => setConfirmCancelSchedule(false)}
                      className="h-8 rounded-lg border border-line-tint/10 bg-muted px-3 text-[12px] font-medium text-secondary-foreground hover:text-foreground"
                    >
                      Không
                    </button>
                    <button
                      type="button"
                      disabled={isSubmittingSchedule}
                      onClick={() =>
                        void handleCancelScheduleSession(
                          editingScheduleId,
                          selectedFormClass?.name ?? 'Lớp học',
                        )
                      }
                      className="h-8 rounded-lg bg-red-700 px-3 text-[12px] font-semibold text-white hover:bg-red-800 disabled:opacity-50"
                    >
                      {isSubmittingSchedule ? 'Đang huỷ...' : 'Xác nhận huỷ'}
                    </button>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 border-t border-line-tint/[0.06] pt-4">
                {editingScheduleId && !confirmCancelSchedule ? (
                  <button
                    type="button"
                    disabled={isSubmittingSchedule}
                    onClick={() => setConfirmCancelSchedule(true)}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-red-500/30 bg-red-500/10 px-3 text-[13px] font-semibold text-status-danger transition-colors hover:bg-red-500/20 disabled:opacity-50"
                  >
                    <Ban className="h-3.5 w-3.5" />
                    Huỷ ca học
                  </button>
                ) : (
                  <span />
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isSubmittingSchedule}
                    onClick={() => setScheduleModalOpen(false)}
                    className="h-9 rounded-xl border border-line-tint/[0.08] bg-muted px-4 text-[13px] font-medium text-secondary-foreground transition-colors hover:text-foreground"
                  >
                    Đóng
                  </button>
                  <button
                    type="button"
                    disabled={isSubmittingSchedule}
                    onClick={() => void handleSaveScheduleSession()}
                    className="h-9 rounded-xl bg-primary px-4 text-[13px] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-50"
                  >
                    {isSubmittingSchedule
                      ? 'Đang lưu...'
                      : editingScheduleId
                        ? 'Lưu thay đổi'
                        : 'Tạo ca học'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: Enrolled Student Roster & Staff Walk-In */}
          {editingScheduleId &&
            (modalTab === 'ROSTER' || !canManageSchedule) && (
              <div className="space-y-3">
                {rosterFeedback && (
                  <div
                    role={rosterFeedback.type === 'error' ? 'alert' : 'status'}
                    className={cn(
                      'flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[12px]',
                      rosterFeedback.type === 'success'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-status-success'
                        : 'border-red-500/30 bg-red-500/10 text-status-danger',
                    )}
                  >
                    <span>{rosterFeedback.message}</span>
                    <button
                      type="button"
                      onClick={() => setRosterFeedback(null)}
                      aria-label="Đóng thông báo"
                      className="rounded p-0.5 hover:bg-foreground/10"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {canManageSchedule &&
                  editingSessionWindow &&
                  (() => {
                    const now = new Date(clock);
                    const walkInCheck = evaluateClassWalkInWindow(
                      editingSessionWindow.startsAtIso,
                      editingSessionWindow.endsAtIso,
                      now,
                    );
                    const isSessionFull =
                      editingBookedCount >= editingSessionWindow.capacity;
                    const canAdmitWalkIn =
                      editingSessionWindow.status ===
                        ScheduleStatus.SCHEDULED &&
                      walkInCheck.allowed &&
                      !isSessionFull;

                    return (
                      <div className="space-y-2.5 rounded-xl border border-line-tint/[0.08] bg-muted p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
                            <UserPlus className="h-3.5 w-3.5 text-primary" />
                            Khách đến trực tiếp tại quầy
                          </span>
                          <span className="text-[11px] tabular-nums text-muted-foreground">
                            Sĩ số: {editingBookedCount}/
                            {editingSessionWindow.capacity}
                          </span>
                        </div>

                        {!walkInCheck.allowed ? (
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            {walkInCheck.reason === 'BEFORE_START'
                              ? `Ca học chưa bắt đầu — vui lòng dùng luồng đặt chỗ trước giờ học. Nhận khách trực tiếp mở trong ${CLASS_WALK_IN_POLICY.graceMinutesAfterStart} phút đầu giờ.`
                              : `Đã ngoài khung giờ nhận khách trực tiếp (chỉ áp dụng từ lúc bắt đầu đến hết phút thứ ${CLASS_WALK_IN_POLICY.graceMinutesAfterStart} và trước khi ca kết thúc).`}
                          </p>
                        ) : isSessionFull ? (
                          <p className="text-[11px] text-status-warning">
                            Lớp học đã đủ sĩ số, không thể nhận thêm khách trực
                            tiếp.
                          </p>
                        ) : (
                          <div className="space-y-2">
                            <MemberCombobox
                              value={walkInMember}
                              onChange={(member) => {
                                walkInRequestKeyRef.current = null;
                                setWalkInMember(member);
                              }}
                              disabled={walkInSubmitting}
                              label="Hội viên đến trực tiếp"
                            />
                            <div className="flex flex-col gap-2 sm:flex-row">
                              <button
                                type="button"
                                disabled={
                                  !canAdmitWalkIn ||
                                  !walkInMemberId ||
                                  walkInSubmitting
                                }
                                onClick={() => void handleDeskWalkInSubmit()}
                                className="h-9 shrink-0 rounded-lg bg-primary px-3 text-[12px] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-45"
                              >
                                {walkInSubmitting
                                  ? 'Đang ghi nhận...'
                                  : 'Điểm danh trực tiếp'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                {rosterLoading ? (
                  <LoadingSkeleton variant="list" />
                ) : rosterItems.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-line-tint/[0.08] bg-muted/50 py-8 text-center">
                    <UserCheck className="mx-auto h-6 w-6 text-subtle-foreground" />
                    <p className="mt-2 text-[13px] font-medium text-secondary-foreground">
                      Chưa có hội viên đăng ký trong ca học này
                    </p>
                  </div>
                ) : (
                  <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                    {rosterItems.map((bk) => {
                      const isPresent =
                        bk.attendance === AttendanceStatus.PRESENT;
                      const isNoShow =
                        bk.attendance === AttendanceStatus.NO_SHOW ||
                        bk.attendance === AttendanceStatus.ABSENT;
                      const isCancelled = bk.status === BookingStatus.CANCELLED;
                      const isPendingBooked =
                        bk.status === BookingStatus.BOOKED &&
                        bk.attendance === AttendanceStatus.PENDING;
                      const nowMs = clock;
                      const classStarted = editingSessionWindow
                        ? new Date(
                            editingSessionWindow.startsAtIso,
                          ).getTime() <= nowMs
                        : false;
                      const classEnded = editingSessionWindow
                        ? new Date(editingSessionWindow.endsAtIso).getTime() <=
                          nowMs
                        : false;

                      return (
                        <div
                          key={bk.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line-tint/[0.06] bg-muted px-3.5 py-2.5"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <p className="text-[13px] font-semibold text-foreground">
                                {bk.memberFullName}
                              </p>
                              {bk.bookingSource ===
                                ClassBookingSource.DESK_WALK_IN && (
                                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                                  Khách trực tiếp
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] font-medium tabular-nums text-muted-foreground">
                              {bk.memberCode}
                              {isCancelled && bk.cancelReason
                                ? ` · Lý do hủy: ${bk.cancelReason}`
                                : ''}
                            </p>
                          </div>

                          <div className="flex items-center gap-1.5">
                            {isCancelled ? (
                              <span className="rounded-md border border-muted-foreground/30 bg-subtle-foreground/10 px-2 py-0.5 text-[11px] font-semibold text-muted-foreground">
                                Đã huỷ
                              </span>
                            ) : isPresent ? (
                              <span className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-status-success">
                                Có mặt
                              </span>
                            ) : isNoShow ? (
                              <span className="rounded-md border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold text-status-danger">
                                Vắng mặt
                              </span>
                            ) : isPendingBooked && classStarted ? (
                              <>
                                <button
                                  type="button"
                                  disabled={rosterActionBusyId !== null}
                                  onClick={() =>
                                    void handleMarkRosterAttendance(
                                      bk.id,
                                      'PRESENT',
                                    )
                                  }
                                  className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-status-success hover:bg-emerald-500/20 disabled:opacity-45"
                                >
                                  Có mặt
                                </button>
                                {classEnded && (
                                  <button
                                    type="button"
                                    disabled={rosterActionBusyId !== null}
                                    onClick={() =>
                                      void handleMarkRosterAttendance(
                                        bk.id,
                                        'ABSENT',
                                      )
                                    }
                                    className="rounded-lg border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-[11px] font-semibold text-status-danger hover:bg-red-500/20 disabled:opacity-45"
                                  >
                                    Vắng mặt
                                  </button>
                                )}
                              </>
                            ) : (
                              <span className="rounded-md border border-line-tint/10 bg-foreground/[0.04] px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
                                Đã đặt chỗ
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex justify-end border-t border-line-tint/[0.06] pt-3">
                  <button
                    type="button"
                    onClick={() => setScheduleModalOpen(false)}
                    className="h-9 rounded-xl border border-line-tint/[0.08] bg-muted px-4 text-[13px] font-medium text-secondary-foreground hover:text-foreground"
                  >
                    Đóng
                  </button>
                </div>
              </div>
            )}
        </div>
      </Dialog>

      {/* Modal 2: Manage Class Types */}
      <Dialog
        open={classTypesModalOpen}
        onClose={() => setClassTypesModalOpen(false)}
        title="Danh mục bộ môn"
        description="Thêm hoặc cập nhật bộ môn lớp nhóm."
        maxWidthClassName="max-w-lg"
      >
        <div className="mt-4 space-y-3">
          {classModalError && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-[12px] text-status-danger">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-danger" />
              <span>{classModalError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <input
              type="text"
              value={newClassName}
              onChange={(e) => setNewClassName(e.target.value)}
              placeholder="Tên bộ môn..."
              className="h-9 rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
            />
            <input
              type="text"
              value={newClassDesc}
              onChange={(e) => setNewClassDesc(e.target.value)}
              placeholder="Mô tả ngắn..."
              className="h-9 rounded-xl border border-line-tint/[0.08] bg-muted px-3 text-[13px] text-foreground focus:border-primary focus:outline-none"
            />
            <button
              type="button"
              disabled={isSubmittingClass}
              onClick={() => void handleCreateClassTemplate()}
              className="h-9 rounded-xl bg-primary px-3 text-[13px] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-50"
            >
              + Thêm bộ môn
            </button>
          </div>

          <div className="max-h-64 space-y-2 overflow-y-auto pt-2">
            {classTemplates.map((cls) => {
              const isEditingThis = editingClassId === cls.id;

              return (
                <div
                  key={cls.id}
                  className="rounded-xl border border-line-tint/[0.06] bg-muted p-3"
                >
                  {isEditingThis ? (
                    <div className="space-y-2">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <input
                          type="text"
                          value={editClassName}
                          onChange={(e) => setEditClassName(e.target.value)}
                          placeholder="Tên bộ môn"
                          className="h-8 rounded-lg border border-line-tint/[0.12] bg-surface px-2.5 text-[13px] text-foreground focus:border-primary focus:outline-none"
                        />
                        <input
                          type="text"
                          value={editClassDesc}
                          onChange={(e) => setEditClassDesc(e.target.value)}
                          placeholder="Mô tả ngắn"
                          className="h-8 rounded-lg border border-line-tint/[0.12] bg-surface px-2.5 text-[13px] text-foreground focus:border-primary focus:outline-none"
                        />
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingClassId(null)}
                          className="h-7 rounded-lg border border-line-tint/10 px-2.5 text-[12px] text-secondary-foreground hover:text-foreground"
                        >
                          Huỷ
                        </button>
                        <button
                          type="button"
                          disabled={isSubmittingClass}
                          onClick={() =>
                            void handleSaveClassTemplateEdit(cls.id)
                          }
                          className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary px-2.5 text-[12px] font-semibold text-primary-foreground hover:bg-primary-hover"
                        >
                          <Check className="h-3.5 w-3.5" />
                          Lưu
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-semibold text-foreground">
                          {cls.name}
                        </p>
                        <p className="truncate text-[12px] text-muted-foreground">
                          {cls.description ?? 'Lớp huấn luyện nhóm tiêu chuẩn'}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => startEditClassTemplate(cls)}
                          className="inline-flex h-8 items-center gap-1 rounded-lg border border-line-tint/[0.08] bg-surface px-2.5 text-[12px] font-medium text-secondary-foreground hover:text-foreground"
                        >
                          <Pencil className="h-3 w-3" />
                          Sửa
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void handleToggleClassTemplateStatus(cls)
                          }
                          className={cn(
                            'h-8 rounded-lg border px-2.5 text-[12px] font-semibold',
                            cls.isActive
                              ? 'border-emerald-500/40 text-status-success'
                              : 'border-muted-foreground/40 text-muted-foreground',
                          )}
                        >
                          {cls.isActive ? 'Đang mở' : 'Tạm ngưng'}
                        </button>
                        <button
                          type="button"
                          aria-label={'Xóa bộ môn ' + cls.name}
                          onClick={() => setDeletingClass(cls)}
                          className="inline-flex h-8 items-center gap-1 rounded-lg border border-rose-500/20 px-2.5 text-xs text-status-danger"
                        >
                          <Trash2 className="size-3" />
                          Xóa
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </Dialog>
      <ConfirmDialog
        open={Boolean(deletingClass)}
        title="Xóa bộ môn?"
        description={
          'Xóa ' +
          (deletingClass?.name ?? '') +
          '? Chỉ xóa được bộ môn chưa có lịch học và chưa gán HLV.'
        }
        onClose={() => {
          if (!classDeleteBusy) setDeletingClass(null);
        }}
        onConfirm={() => void handleDeleteClassTemplate()}
        isSubmitting={classDeleteBusy}
        confirmLabel="Xóa bộ môn"
      />
    </div>
  );
}
