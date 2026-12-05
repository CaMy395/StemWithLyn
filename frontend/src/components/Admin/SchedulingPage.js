import React, { useState, useEffect } from 'react';
import axios from 'axios';
import Calendar from 'react-calendar';
import 'react-calendar/dist/Calendar.css';
import { FaCalendarAlt, FaChevronLeft, FaChevronRight, FaClock, FaEdit, FaPlus, FaTrash, FaTimes } from 'react-icons/fa';
import '../../App.css';
import appointmentTypes from '../../data/appointmentTypes.json';
import { statuses, statusLabel, countsTowardExpectedPay } from '../../appointmentStatus';
import '../../AppointmentStatus.css';

const toDateKey = (value) => {
    if (!value) return '';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

const clockMinutes = (value) => {
    const [hours, minutes] = String(value || '').split(':').map(Number);
    return Number.isFinite(hours) && Number.isFinite(minutes) ? hours * 60 + minutes : null;
};

const clockTime = (minutes) => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

const appointmentProgram = (appointment, clients) => {
    const category = appointment.client_category || clients.find(client => Number(client.id) === Number(appointment.client_id))?.category || '';
    const value = category.toLowerCase();
    if (value.includes('bwla')) return 'bwla';
    if (value.includes('united mentor')) return 'united-mentors';
    if (value.includes('above') && value.includes('beyond')) return 'above-beyond';
    if (value.includes('club z')) return 'club-z';
    return 'stem';
};

const appointmentWeeklyValue = (appointment, clients) => {
    if (!countsTowardExpectedPay(appointment)) return 0;
    const program = appointmentProgram(appointment, clients);
    if (program === 'stem') {
        const listedPrice = appointmentTypes.find(type => type.title === appointment.title)?.price;
        const recordedPrice = Number(appointment.price);
        const amount = recordedPrice > 0 ? recordedPrice : Number(listedPrice ?? 0);
        return Number.isFinite(amount) ? amount : 0;
    }
    const rate = program === 'club-z' ? 25 : program === 'above-beyond' ? 40 : 30;
    const minutes = value => {
        const [hours, mins] = String(value || '').split(':').map(Number);
        return Number.isFinite(hours) && Number.isFinite(mins) ? hours * 60 + mins : null;
    };
    const start = minutes(appointment.time);
    const end = minutes(appointment.end_time);
    return start !== null && end !== null && end > start ? rate * (end - start) / 60 : 0;
};

const SchedulingPage = () => {
    const [appointments, setAppointments] = useState([]);
    const [selectedAppointmentIds, setSelectedAppointmentIds] = useState([]);
    const [bulkDeleting, setBulkDeleting] = useState(false);
    const [statusSaving, setStatusSaving] = useState(false);
    const [appointmentStatusFilter, setAppointmentStatusFilter] = useState('active');
    const [statusNote, setStatusNote] = useState('');
    const [cancellationNoticeTime, setCancellationNoticeTime] = useState('');
    const matchesStatus = appointment => appointmentStatusFilter === 'all' || (appointmentStatusFilter === 'active'
        ? statuses.some(item => item.value === (appointment.status || 'scheduled') && item.active)
        : (appointment.status || 'scheduled') === appointmentStatusFilter);
    const changeAppointmentStatus = async (ids, value) => {
        if (!value || !ids.length || statusSaving) return;
        setStatusSaving(true);
        try {
            const { data } = await axios.post(`${apiUrl}/appointments/bulk-status`, { ids, status: value, note: statusNote, ...(value === 'cancelled' && cancellationNoticeTime ? { cancelledAt: new Date(cancellationNoticeTime).toISOString() } : {}) }, { headers: { Authorization: `Bearer ${localStorage.getItem('portalToken') || ''}` } });
            setAppointments(current => current.map(item => { const updated = data.appointments.find(row => row.id === item.id); return updated ? { ...item, ...updated } : item; }));
            setEditingAppointment(current => { const updated = data.appointments.find(row => row.id === current?.id); return updated ? { ...current, ...updated } : current; });
            setSelectedAppointmentIds([]); setStatusNote(''); setCancellationNoticeTime('');
            setStatus({ type: data.calendarWarning ? 'error' : 'success', message: `${data.appointments.length} appointment(s) updated: ${[...new Set(data.appointments.map(item => statusLabel(item.status)))].join(', ')}.${data.calendarWarning ? ' Status saved, but Google Calendar could not be updated. Check the calendar event.' : ''}` });
        } catch (error) { setStatus({ type: 'error', message: error.response?.data?.error || 'Could not update appointment status.' }); }
        finally { setStatusSaving(false); }
    };
    const [clients, setClients] = useState([]);
    const [selectedDate, setSelectedDate] = useState(new Date());
    const [blockedTimes, setBlockedTimes] = useState([]);
    const [showBlockModal, setShowBlockModal] = useState(false);
    const [showAppointmentModal, setShowAppointmentModal] = useState(false);
    const [blockDate, setBlockDate] = useState('');
    const [blockEndDate, setBlockEndDate] = useState('');
    const [blockStartTime, setBlockStartTime] = useState('');
    const [blockEndTime, setBlockEndTime] = useState('');
    const [blockWholeDay, setBlockWholeDay] = useState(false);
    const [blockLabel, setBlockLabel] = useState('');
    const [savingBlock, setSavingBlock] = useState(false);
    const [holidays, setHolidays] = useState([]);
    const [isLoading, setIsLoading] = useState(true);
    const [status, setStatus] = useState({ type: '', message: '' });
    const [filters, setFilters] = useState({ appointments: true, blocks: true });
    const [isWeekView, setIsWeekView] = useState(() => localStorage.getItem('stemScheduleView') !== 'month');


    // NEW: plus button options modal (Add Appointment / Block Time)
    const [showPlusOptionsModal, setShowPlusOptionsModal] = useState(false);

    const [newAppointment, setNewAppointment] = useState({
        title: '',
        client: '',
        date: '',
        time: '',
        endTime: '',
        description: '',
        price: '',
        notifyClient: false,
        recurrence: '',
        occurrences: 1,
        weekdays: [],
    });

    const [editingAppointment, setEditingAppointment] = useState(null);

    const apiUrl = process.env.REACT_APP_API_URL || 'http://localhost:3001';

    useEffect(() => {
        localStorage.setItem('stemScheduleView', isWeekView ? 'week' : 'month');
    }, [isWeekView]);
    
    const fetchBlockedTimes = async () => {
        try {
            const response = await axios.get(`${apiUrl}/api/schedule/block`);
    
            console.log("📥 RAW Blocked Times Response:", JSON.stringify(response.data, null, 2));
    
            if (response.data.blockedTimes && response.data.blockedTimes.length > 0) {
                const updatedBlockedTimes = response.data.blockedTimes.map(({ timeSlot, label, date, duration }) => ({
                    timeSlot: timeSlot.trim(),
                    label: label ? label.trim() : "Blocked",
                    duration: Number(duration) || Number(label?.match(/\(([\d.]+)\s*hours?\)/i)?.[1]) || 1,
                    date: new Date(date).toISOString().split('T')[0] // ✅ Ensure date is in YYYY-MM-DD format
                }));
                
                console.log("✅ Updated Blocked Times in State:", updatedBlockedTimes);
                setBlockedTimes(updatedBlockedTimes);
            }
        } catch (error) {
            console.error("❌ Error fetching blocked times:", error);
        }
    };
    
    useEffect(() => {
        const fetchHolidays = async () => {
          try {
            const response = await fetch('https://date.nager.at/api/v3/PublicHolidays/2025/US');
            const data = await response.json();
            const formatted = data.map(holiday => ({
              date: holiday.date, // format: YYYY-MM-DD
              name: holiday.localName,
            }));
            setHolidays(formatted);
          } catch (error) {
            console.error('❌ Failed to fetch holidays:', error);
          }
        };
      
        fetchHolidays();
      }, []);

    useEffect(() => {
    setSelectedDate(new Date());
    }, []);

  
    useEffect(() => {
        const fetchData = async () => {
            setIsLoading(true);
            try {
                const [appointmentsRes, clientsRes] = await Promise.all([
                    axios.get(`${apiUrl}/appointments`, { headers: { Authorization: `Bearer ${localStorage.getItem("portalToken") || ""}` } }),
                    axios.get(`${apiUrl}/api/clients`)
                ]);
    
                console.log("👥 Clients fetched:", clientsRes.data);
    
                const processedAppointments = appointmentsRes.data.map((appointment) => ({
                    ...appointment,
                    date: new Date(appointment.date).toISOString().split("T")[0] 
                }));
                setAppointments(processedAppointments);
                setClients(clientsRes.data);
    
                // ✅ Fetch blocked times for the selected date
                await fetchBlockedTimes(); // ✅ No need to add as a dependency
    
            } catch (error) {
                console.error("❌ Error fetching data:", error);
                setStatus({ type: 'error', message: 'The schedule could not be loaded. Please try again.' });
            } finally {
                setIsLoading(false);
            }
        };
    
        fetchData();
    }, [apiUrl]); // ✅ `fetchBlockedTimes` is called inside, so it's safe
    
    
    useEffect(() => {
        const refreshAppointments = async () => {
            try {
                const response = await axios.get(`${apiUrl}/appointments`, { headers: { Authorization: `Bearer ${localStorage.getItem("portalToken") || ""}` } });
                setAppointments(response.data.map(appointment => ({ ...appointment, date: toDateKey(appointment.date) })));
            } catch (error) { console.error('Could not refresh schedule:', error); }
        };
        window.addEventListener('focus', refreshAppointments);
        const timer = window.setInterval(refreshAppointments, 30000);
        return () => { window.removeEventListener('focus', refreshAppointments); window.clearInterval(timer); };
    }, [apiUrl]);

const formatTime = (time) => {
  if (time == null) return "";

  const s = String(time);

  // If already HH:MM or HH:MM:SS, format nicely
  if (s.includes(":")) {
    const [hh, mm] = s.split(":");
    const d = new Date();
    d.setHours(Number(hh || 0), Number(mm || 0), 0, 0);
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(d);
  }

  // If passed "7" or 7 -> treat as 07:00
  const hour = Number(s);
  if (!Number.isFinite(hour)) return s;

  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d);
};

    const handleAddOrUpdateAppointment = async (e) => {
        e.preventDefault();
    
        const clientId = parseInt(newAppointment.client, 10);
        const selectedClient = clients.find(c => c.id === clientId);
    
        if (!selectedClient) {
            alert("❌ Error: Selected client not found!");
            return;
        }
    
        const {
            title,
            date,
            time,
            endTime,
            description,
            recurrence = '',
            price,
            notifyClient = false,
            occurrences = 1,
            weekdays = []
        } = newAppointment;
    const safeTime = time ? String(time) : "";
const safeEndTime = endTime ? String(endTime) : "";

        const startMinutes = clockMinutes(safeTime);
        const endMinutes = clockMinutes(safeEndTime);
        if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes || endMinutes - startMinutes > 6 * 60) {
            alert('Choose an end time after the start time. Appointments cannot exceed 6 hours.');
            return;
        }

        const baseAppointment = {
  title,
  client_id: clientId,
  client_name: selectedClient.full_name || 'Unknown',
  client_email: selectedClient.email || 'Unknown',
  time: safeTime,
  end_time: safeEndTime,
  description,
  isAdmin: true,
  price: price === '' ? undefined : Number(price),
  send_notification: notifyClient,
  recurrence,
  occurrences,
  weekdays,
  date,
};

    
        try {
            if (editingAppointment) {
                // PATCH existing appointment
                const patchBody = {
  title,
  description,
  date,
  time: safeTime,
  end_time: safeEndTime,
  client_id: clientId,
  ...(Number(price || 0) !== Number(editingAppointment.price || 0)
    ? { price: price === '' ? 0 : Number(price) }
    : {}),
  send_notification: notifyClient,
};

    
                const response = await axios.patch(`${apiUrl}/appointments/${editingAppointment.id}`, patchBody, {
                    headers: { Authorization: `Bearer ${localStorage.getItem('portalToken') || ''}` }
                });
                alert(`✅ Appointment updated successfully!`);
    
                // Update local state
                setAppointments(prev =>
                    prev.map(appt => appt.id === editingAppointment.id ? response.data : appt)
                );
            } else {
                // POST new appointment(s)
                const response = await axios.post(`${apiUrl}/appointments`, baseAppointment, {
                    headers: { Authorization: `Bearer ${localStorage.getItem('portalToken') || ''}` },
                });
                alert(`✅ ${response.data.appointments.length} appointment(s) added successfully!`);
                setAppointments([...appointments, ...response.data.appointments]);
            }
    
            // Reset form
            setNewAppointment({ 
                title: '', 
                client: '', 
                date: '', 
                time: '', 
                endTime: '', 
                description: '',
                price: '',
                notifyClient: false,
                recurrence: '',
                occurrences: 1,
                weekdays: [],
            });
            setEditingAppointment(null);
            setShowAppointmentModal(false);
        } catch (err) {
            console.error("❌ Error saving appointment:", err);
            alert(err?.response?.data?.error || 'Error saving appointment.');
        }
    };
    
    const handleDrop = async (e, newDate, newHour) => {
        const appointmentId = e.dataTransfer.getData('appointmentId');
        if (!appointmentId) return;
      
        try {
          const appt = appointments.find((a) => a.id === parseInt(appointmentId, 10));
          if (!appt) return;
      
          const oldStart = clockMinutes(appt.time);
          const oldEnd = clockMinutes(appt.end_time);
          const duration = oldStart !== null && oldEnd !== null && oldEnd > oldStart ? oldEnd - oldStart : 60;
          const originalMinute = oldStart === null ? 0 : oldStart % 60;
          const newStart = newHour * 60 + originalMinute;
          const newEnd = newStart + duration;
          if (newEnd >= 24 * 60) throw new Error('The appointment would extend past midnight.');
          const formattedNewTime = clockTime(newStart);
          const formattedNewEndTime = clockTime(newEnd);
      
          await axios.patch(`${apiUrl}/appointments/${appt.id}`, {
            title: appt.title,
            description: appt.description,
            date: newDate,
            time: formattedNewTime,
            end_time: formattedNewEndTime,
            client_id: appt.client_id,
          });
      
          // After update, re-fetch appointments
          const res = await axios.get(`${apiUrl}/appointments`, { headers: { Authorization: `Bearer ${localStorage.getItem("portalToken") || ""}` } });
          const updatedAppointments = res.data.map((a) => ({
            ...a,
            date: new Date(a.date).toISOString().split('T')[0]
          }));
      
          setAppointments(updatedAppointments);
        } catch (error) {
          console.error("Error during drag and drop update:", error);
          alert('Error moving appointment.');
        }
      };     
    
    const handleBlockTime = async () => {
        if (!blockDate || !blockEndDate || !blockLabel.trim() || (!blockWholeDay && (!blockStartTime || !blockEndTime))) {
            setStatus({ type: 'error', message: 'Complete the dates, reason, and time range.' });
            return;
        }
        const startDate = new Date(`${blockDate}T00:00:00Z`);
        const endDate = new Date(`${blockEndDate}T00:00:00Z`);
        const dayCount = Math.round((endDate - startDate) / 86400000) + 1;
        if (!Number.isFinite(dayCount) || dayCount < 1 || dayCount > 31) {
            setStatus({ type: 'error', message: 'Choose a date range of 1 to 31 days.' });
            return;
        }
        const startTime = blockWholeDay ? '00:00' : blockStartTime;
        const toMinutes = value => { const [h, m] = value.split(':').map(Number); return h * 60 + m; };
        const duration = blockWholeDay ? 24 : (toMinutes(blockEndTime) - toMinutes(startTime)) / 60;
        if (!Number.isFinite(duration) || duration <= 0 || duration > 24) {
            setStatus({ type: 'error', message: 'End time must be after start time.' });
            return;
        }
        const blockedEntries = Array.from({ length: dayCount }, (_, index) => {
            const date = new Date(startDate);
            date.setUTCDate(date.getUTCDate() + index);
            const dateKey = date.toISOString().slice(0, 10);
            return { timeSlot: `${dateKey}-${startTime}`, label: `${blockLabel.trim()} (${duration} hours)`, date: dateKey, duration };
        });
        setSavingBlock(true);
        try {
            const response = await axios.post(`${apiUrl}/api/schedule/block`, { blockedTimes: blockedEntries });
            if (response.data.success) {
                const changed = new Set(blockedEntries.map(entry => `${entry.date}:${entry.timeSlot}`));
                setBlockedTimes(prev => [...prev.filter(entry => !changed.has(`${entry.date}:${entry.timeSlot}`)), ...blockedEntries]);
                setStatus({ type: 'success', message: `${dayCount} day${dayCount === 1 ? '' : 's'} blocked.` });
            }
            setShowBlockModal(false);
            setBlockDate('');
            setBlockEndDate('');
            setBlockStartTime('');
            setBlockEndTime('');
            setBlockWholeDay(false);
            setBlockLabel('');
        } catch (error) {
            setStatus({ type: 'error', message: error?.response?.data?.error || 'Could not save blocked dates.' });
        } finally { setSavingBlock(false); }
    };
    
    const handleEditAppointment = (appointment) => {
        setEditingAppointment(appointment);
        setNewAppointment({
            title: appointment.title,
            client: appointment.client_id,
            date:  new Date(appointment.date).toISOString().split('T')[0], // Format to YYYY-MM-DD
            time: appointment.time,
            endTime: appointment.end_time,
            description: appointment.description,
            price: Number(appointment.price) > 0 ? String(appointment.price) : '',
            notifyClient: false,
            recurrence: '',
            occurrences: 1,
            weekdays: [],
        });
        setShowAppointmentModal(true);
    };

    const handleDeleteAppointment = (appointmentId) => {
        if (window.confirm('Are you sure you want to delete this appointment?')) {
            axios.delete(`${apiUrl}/appointments/${appointmentId}`, {
                headers: {
                    'Content-Type': 'application/json',
                },
            })
            .then(() => {
                alert('Appointment deleted successfully!');
                setAppointments((prev) =>
                    prev.filter((appt) => appt.id !== appointmentId)
                );
            })
            .catch((err) => alert('Error deleting appointment:', err));
        }
    };

    const handleBulkDelete = async () => {
        if (!selectedAppointmentIds.length || bulkDeleting) return;
        if (!window.confirm(`Delete ${selectedAppointmentIds.length} selected sessions? Calendar invitations may send cancellation notices.`)) return;
        setBulkDeleting(true);
        try {
            const { data } = await axios.post(`${apiUrl}/appointments/bulk-delete`, { ids: selectedAppointmentIds }, { headers: { Authorization: `Bearer ${localStorage.getItem('portalToken') || ''}` } });
            const deleted = new Set(data.deletedIds || []);
            setAppointments((prev) => prev.filter((appt) => !deleted.has(appt.id)));
            setSelectedAppointmentIds([]);
            setStatus({ type: 'success', message: `${deleted.size} sessions deleted.${data.calendarFailures?.length ? ` ${data.calendarFailures.length} calendar events could not be removed.` : ''}` });
        } catch (error) {
            setStatus({ type: 'error', message: error?.response?.data?.error || 'Could not delete selected sessions.' });
        } finally { setBulkDeleting(false); }
    };

    const handleDeleteBlockedTime = async (blocked) => {
        if (window.confirm(`Are you sure you want to remove the blocked time at ${formatTime(blocked.timeSlot.split('-').pop())}?`)) {
            try {
                await axios.delete(`${apiUrl}/api/schedule/block`, { data: { timeSlot: blocked.timeSlot, date: blocked.date } });
    
                setBlockedTimes(prev => prev.filter(bt => !(bt.timeSlot === blocked.timeSlot && bt.date === blocked.date)));
                console.log(`✅ Blocked time removed: ${blocked.timeSlot} on ${blocked.date}`);
            } catch (error) {
                console.error("❌ Error deleting blocked time:", error);
                alert("Failed to delete blocked time.");
            }
        }
    };
    
    const getTileContent = ({ date }) => {
        const formatDate = (d) => new Date(d).toISOString().split('T')[0];
        const calendarDate = formatDate(date);

        const appointmentsOnDate = appointments.filter(matchesStatus).filter((appointment) => formatDate(appointment.date) === calendarDate);

        return (
            <div>
                {appointmentsOnDate.length > 0 && (
                    <span style={{ color: 'purple' }}>{appointmentsOnDate.length} Appointment(s)</span>
                )}
            </div>
        );
    };

    
    const goToPreviousWeek = () => {
        setSelectedDate((prevDate) => {
            const newDate = new Date(prevDate);
            newDate.setDate(newDate.getDate() - 7); // Move back 7 days
            return newDate;
        });
    };
    
    const goToNextWeek = () => {
        setSelectedDate((prevDate) => {
            const newDate = new Date(prevDate);
            newDate.setDate(newDate.getDate() + 7); // Move forward 7 days
            return newDate;
        });
    };
    
    const weekView = () => {
        console.log("Appointments:", appointments); // Log the full appointments array

        const startOfWeek = new Date(selectedDate);
        startOfWeek.setDate(selectedDate.getDate() - selectedDate.getDay()); // Start on Sunday
        startOfWeek.setHours(0, 0, 0, 0); // Ensure time is midnight

        const hours = Array.from({ length: 15 }, (_, i) => i+8); // Generate hours: 8am–10pm
        const weekDates = Array.from({ length: 7 }, (_, i) => {
            const day = new Date(startOfWeek);
            day.setDate(startOfWeek.getDate() + i);
            return day;
        });
    
        const formatHour = (hour) => {
            const period = hour < 12 ? 'AM' : 'PM';
            const formattedHour = hour % 12 === 0 ? 12 : hour % 12;
            return `${formattedHour}:00 ${period}`;
        };
    
        const now = new Date();
        const currentDay = now.toLocaleDateString('en-CA'); // Outputs YYYY-MM-DD in local timezone
        const currentHour = now.getHours(); // Current hour (0–23)
        const currentMinutes = now.getMinutes(); // Current minutes (0–59)
    
        return (
            <div className="week-view">
                <div className="week-navigation">
                    <button onClick={goToPreviousWeek}>&lt; Previous Week</button>
                    <h3>{`Week of ${weekDates[0].toDateString()} - ${weekDates[6].toDateString()}`}</h3>
                    <button onClick={goToNextWeek}>Next Week &gt;</button>
                </div>
                <table>
                    <thead>
                        <tr>
                            <th>Time</th>
                            {weekDates.map((date, i) => (
                                <th 
                                    key={i}
                                    onClick={() => setSelectedDate(date)} // Update selectedDate on click
                                    style={{ cursor: 'pointer', textAlign: 'center' }} // Add pointer cursor for clarity
                                >
                                    <div style={{ textAlign: 'center' }}>
                                        {date.toLocaleDateString('en-US', { weekday: 'short' })}
                                        <br />
                                        {date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                                    </div>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {hours.map((hour) => (
                            <tr key={hour}>
                                <td>{formatHour(hour)}</td>
                                {weekDates.map((date, dayIndex) => {
                                    const dayString = date.toISOString().split('T')[0];
                                    const holiday = holidays.find(h => h.date === dayString);

                                    // Render the part of each appointment that falls within this hour.
                                    // Splitting it by hour prevents a :30 appointment from being clipped by the next table row.
                                    const appointmentEntriesAtTime = appointments.filter(matchesStatus).flatMap((appointment) => {
                                        const normalizedDate = new Date(appointment.date).toISOString().split('T')[0];
                                        if (normalizedDate !== dayString) return [];
                                        const [startHour, startMinute = 0] = String(appointment.time || '').split(':').map(Number);
                                        const [endHour, endMinute = 0] = String(appointment.end_time || '').split(':').map(Number);
                                        const appointmentStart = startHour * 60 + startMinute;
                                        const appointmentEnd = endHour * 60 + endMinute;
                                        const slotStart = hour * 60;
                                        const segmentStart = Math.max(appointmentStart, slotStart);
                                        const segmentEnd = Math.min(appointmentEnd, slotStart + 60);
                                        if (!Number.isFinite(appointmentStart) || !Number.isFinite(appointmentEnd) || segmentEnd <= segmentStart) return [];
                                        return [{
                                            ...appointment,
                                            segmentStart,
                                            segmentEnd,
                                            slotStart,
                                            firstSegment: appointmentStart >= slotStart,
                                            lastSegment: appointmentEnd <= slotStart + 60,
                                        }];
                                    });
                                    
                                    const blockedEntriesAtTime = blockedTimes.flatMap((b) => {
                                        if (b.date !== dayString) return [];
                                        const [startHour, startMinutes = 0] = b.timeSlot.split('-').pop().split(':').map(Number);
                                        const duration = Number(b.duration) || Number(b.label?.match(/\(([\d.]+)\s*hours?\)/i)?.[1]) || 1;
                                        const blockStart = startHour * 60 + startMinutes;
                                        const blockEnd = blockStart + duration * 60;
                                        const slotStart = hour * 60;
                                        const segmentStart = Math.max(blockStart, slotStart);
                                        const segmentEnd = Math.min(blockEnd, slotStart + 60);
                                        return segmentEnd > segmentStart ? [{ ...b, segmentStart, segmentEnd, slotStart, firstSegment: blockStart >= slotStart }] : [];
                                    });
                                    
                                    return (
                                        <td
                                            key={dayIndex}
                                            className="time-slot"
                                            style={{ position: 'relative', verticalAlign: 'top', height: '30px', cursor: 'pointer' }}
                                            onClick={() => {
                                                setNewAppointment({
                                                    title: '',
                                                    client: '',
                                                    date: dayString,
                                                    time: `${hour.toString().padStart(2, '0')}:00`,
                                                    endTime: '',
                                                    description: '',
                                                    price: '',
                                                    notifyClient: false,
                                                    recurrence: '',
                                                    occurrences: 1,
                                                    weekdays: [],
                                                });
                                                setEditingAppointment(null);
                                                setShowAppointmentModal(true);
                                            }}
                                            onDragOver={(e) => e.preventDefault()} // <<< ⭐ ALLOW DROP
                                            onDrop={(e) => handleDrop(e, dayString, hour)} // <<< ⭐ HANDLE DROP
                                        >
                                            {/* Paint each hour touched by a blocked interval, including partial hours. */}
                                            {blockedEntriesAtTime.map((blocked, index) => {
                                                return (
                                                    <div
                                                        key={`${blocked.timeSlot}-${index}`}
                                                        className="blocked-indicator"
                                                        title={blocked.label || 'Blocked'}
                                                        style={{
                                                            position: 'absolute',
                                                            top: `${((blocked.segmentStart - blocked.slotStart) / 60) * 100}%`,
                                                            left: 0,
                                                            right: 0,
                                                            height: `${((blocked.segmentEnd - blocked.segmentStart) / 60) * 100}%`,
                                                            backgroundColor: '#d3d3d3',
                                                            textAlign: 'center',
                                                            fontWeight: 'bold',
                                                            display: 'flex',
                                                            alignItems: 'center',
                                                            justifyContent: 'center',
                                                            zIndex: 2,
                                                            boxSizing: 'border-box',
                                                            overflow: 'hidden',
                                                        }}
                                                        onClick={(event) => event.stopPropagation()}
                                                    >
                                                        {blocked.firstSegment ? (blocked.label || 'Blocked') : 'Blocked'}
                                                    </div>
                                                );
                                            })}

                                            {/* Render the red line for the current time */}
                                            {currentDay === dayString && currentHour === hour && (
                                                <div
                                                    style={{
                                                        position: 'absolute',
                                                        top: `${(currentMinutes / 60) * 100}%`,
                                                        left: 0,
                                                        right: 0,
                                                        height: '2px',
                                                        backgroundColor: 'red',
                                                        zIndex: 10,
                                                    }}
                                                />
                                            )}
                                            <div>
                                                
                                                {/* Render appointments */}
                                                {appointmentEntriesAtTime.map((appointment, index) => {
                                                    const topPercentage = ((appointment.segmentStart - appointment.slotStart) / 60) * 100;
                                                    const heightPercentage = ((appointment.segmentEnd - appointment.segmentStart) / 60) * 100;
                                                    return (
                                                        <div
                                                            key={`${appointment.id}-${hour}`}
                                                            className={`event appointment program-${appointmentProgram(appointment, clients)} ${appointment.firstSegment ? 'segment-start' : 'segment-continuation'} ${appointment.lastSegment ? 'segment-end' : 'segment-continues'} ${index > 0 ? 'overlapping' : ''}`}
                                                            draggable
                                                            onDragStart={(e) => {
                                                                e.dataTransfer.setData('appointmentId', appointment.id);
                                                            }}
                                                            onClick={(event) => event.stopPropagation()}
                                                            style={{
                                                                position: 'absolute',
                                                                top: appointment.firstSegment ? `${topPercentage}%` : '-1px',
                                                                height: appointment.firstSegment ? `${heightPercentage}%` : `calc(${heightPercentage}% + 1px)`,
                                                                padding: '2px',
                                                                zIndex: 4,
                                                                boxSizing: 'border-box',
                                                                borderRadius: appointment.firstSegment && appointment.lastSegment ? '6px' : appointment.firstSegment ? '6px 6px 0 0' : appointment.lastSegment ? '0 0 6px 6px' : 0,
                                                                cursor: 'grab', // show hand cursor
                                                            }}
                                                        >

{appointment.firstSegment ? `${clients.find((c) => Number(c.id) === Number(appointment.client_id))?.full_name || 'Unknown'} - ${appointment.title} · ${statusLabel(appointment.status)}` : ''}
                                                    
                                                        </div>
                                                    );
                                                })}
                                                {hour ===9 && holiday && (
                                                    <div
                                                    style={{
                                                        backgroundColor: '#ffe6e6',
                                                        color: '#990000',
                                                        fontWeight: 'bold',
                                                        textAlign: 'center',
                                                        padding: '2px',
                                                    }}
                                                    >
                                                    🎉 {holiday.name}
                                                    </div>
                                                )}
                                            </div>  
                                       </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        );
    };

    const selectedKey = toDateKey(selectedDate);
    const weekStart = new Date(selectedDate);
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6);
    const weekStartKey = toDateKey(weekStart);
    const weekEndKey = toDateKey(weekEnd);
    const weekAppointments = appointments.filter(appointment => {
        const date = toDateKey(appointment.date);
        return date >= weekStartKey && date <= weekEndKey && countsTowardExpectedPay(appointment);
    });
    const weeklyProfit = weekAppointments.reduce((sum, appointment) => sum + appointmentWeeklyValue(appointment, clients), 0);
    const dayAppointments = filters.appointments ? appointments.filter(matchesStatus).filter((item) => toDateKey(item.date) === selectedKey) : [];
    const dayBlocks = filters.blocks ? blockedTimes.filter((item) => toDateKey(item.date) === selectedKey) : [];

    return (
        <div className="stem-scheduler-page">
            <header className="stem-scheduler-header">
                <div><span className="stem-scheduler-kicker">ADMIN WORKSPACE</span><h1>Schedule</h1><p>Manage tutoring appointments and availability in one place.</p></div>
                <button className="stem-scheduler-primary" onClick={() => setShowPlusOptionsModal(true)}><FaPlus /> Add to schedule</button>
            </header>

            <div className="stem-scheduler-toolbar">
                <div className="stem-date-nav">
                    <button onClick={goToPreviousWeek} aria-label="Previous week"><FaChevronLeft /></button>
                    <button onClick={() => setSelectedDate(new Date())}>Today</button>
                    <button onClick={goToNextWeek} aria-label="Next week"><FaChevronRight /></button>
                    <strong>{selectedDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}</strong>
                </div>
                <div className="stem-view-switch"><button className={isWeekView ? 'active' : ''} onClick={() => setIsWeekView(true)}><FaClock /> Week</button><button className={!isWeekView ? 'active' : ''} onClick={() => setIsWeekView(false)}><FaCalendarAlt /> Month</button></div>
            </div>
            <div className="stem-weekly-profit"><div><span>WEEKLY SCHEDULED PROFIT</span><strong>{new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(weeklyProfit)}</strong></div><small>{weekStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – {weekEnd.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · {weekAppointments.length} appointment{weekAppointments.length === 1 ? '' : 's'} · Excludes canceled, not completed, no-show, and needs rescheduling</small></div>

            <div className="stem-scheduler-filters">
                <label className="appointments"><input type="checkbox" checked={filters.appointments} onChange={(e) => setFilters({ ...filters, appointments: e.target.checked })} /> Appointments <span>{appointments.filter(matchesStatus).length}</span></label>
                <label className="blocks"><input type="checkbox" checked={filters.blocks} onChange={(e) => setFilters({ ...filters, blocks: e.target.checked })} /> Blocked time <span>{blockedTimes.length}</span></label>
            </div>
            <div className="stem-program-legend"><span className="program-stem">STEM with Lyn</span><span className="program-bwla">BWLA</span><span className="program-united-mentors">United Mentors</span><span className="program-above-beyond">Above &amp; Beyond</span><span className="program-club-z">Club Z</span><span className="program-blocked">Blocked</span></div>

            <div className="stem-scheduler-filters">
                <label>Show status <select value={appointmentStatusFilter} onChange={event => setAppointmentStatusFilter(event.target.value)}><option value="active">Active sessions</option><option value="all">All statuses (including history)</option>{statuses.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
                <label>Status note (optional)<input value={statusNote} maxLength={1000} onChange={event => setStatusNote(event.target.value)} placeholder="Reason or follow-up" /></label>
                <label>Cancellation notice received (optional; defaults to now)<input type="datetime-local" value={cancellationNoticeTime} onChange={event => setCancellationNoticeTime(event.target.value)} /></label>
                <label>Mark selected <select aria-label="Mark selected appointments" value="" disabled={!selectedAppointmentIds.length || statusSaving} onChange={event => changeAppointmentStatus(selectedAppointmentIds, event.target.value)}><option value="">Choose status ({selectedAppointmentIds.length})</option>{statuses.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
                <button type="button" onClick={() => setSelectedAppointmentIds(dayAppointments.map((appt) => appt.id))}>Select all on this day</button>
                <button type="button" onClick={() => setSelectedAppointmentIds([])}>Clear selection</button>
                <button type="button" disabled={!selectedAppointmentIds.length || bulkDeleting} onClick={handleBulkDelete}>Delete selected ({selectedAppointmentIds.length})</button>
            </div>

            {status.message && <div className={`stem-scheduler-status ${status.type}`}><span>{status.message}</span><button onClick={() => setStatus({ type: '', message: '' })}><FaTimes /></button></div>}
            {isLoading && <div className="stem-scheduler-loading"><span /> Loading schedule…</div>}

            <p className="appointment-status-help">Past appointments stay Scheduled until you review them. Mark Canceled to retain the record and exclude expected pay. Use Needs rescheduling until a new date is agreed; edit the date/time to mark Rescheduled. Same-day cancellations or less than 24 hours’ notice become No-show and use a package session. Status changes do not record payments or refunds.</p>
            <div className="stem-calendar-workspace">
                {isWeekView ? weekView() : <Calendar value={selectedDate} onChange={setSelectedDate} tileContent={getTileContent} calendarType="gregory" />}
            </div>

            <section className="stem-day-agenda">
                <div className="stem-agenda-heading"><div><span>SELECTED DAY</span><h2>{selectedDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}</h2></div></div>
                {dayAppointments.length === 0 && dayBlocks.length === 0 && <div className="stem-empty-agenda"><FaCalendarAlt /><strong>Nothing scheduled</strong><span>This day is open. Add an appointment or block off time.</span></div>}
                <div className="stem-agenda-grid">
                    {dayAppointments.map((appointment) => <article className={`stem-agenda-card appointment program-${appointmentProgram(appointment, clients)}`} key={appointment.id}><label aria-label={`Select ${appointment.title}`}><input type="checkbox" checked={selectedAppointmentIds.includes(appointment.id)} onChange={(e) => setSelectedAppointmentIds((prev) => e.target.checked ? [...prev, appointment.id] : prev.filter((id) => id !== appointment.id))} /></label><div className="stem-agenda-time">{formatTime(appointment.time)}<small>{formatTime(appointment.end_time)}</small></div><div className="stem-agenda-copy"><span className={`appointment-status status-${appointment.status || 'scheduled'}`}>{statusLabel(appointment.status)}</span><strong>{appointment.title}</strong><p>{clients.find((client) => Number(client.id) === Number(appointment.client_id))?.full_name || appointment.client_name || 'Client'}</p>{appointment.description && <small>{appointment.description}</small>}{appointment.status_note && <small>Status note: {appointment.status_note}</small>}</div><div className="stem-card-actions"><label className="appointment-status-control">Status<select aria-label={`Status for ${appointment.client_name || appointment.title}`} value={appointment.status || "scheduled"} disabled={statusSaving} onChange={event => changeAppointmentStatus([appointment.id], event.target.value)}>{statuses.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label><button onClick={() => handleEditAppointment(appointment)} aria-label="Edit"><FaEdit /></button><button className="danger" onClick={() => handleDeleteAppointment(appointment.id)} aria-label="Delete"><FaTrash /></button></div></article>)}
                    {dayBlocks.map((blocked) => <article className="stem-agenda-card block" key={`${blocked.date}-${blocked.timeSlot}`}><div className="stem-agenda-time">{blocked.timeSlot.endsWith('00:00') && Number(blocked.duration) === 24 ? 'All day' : formatTime(blocked.timeSlot.split('-').pop())}</div><div className="stem-agenda-copy"><span>BLOCKED</span><strong>{blocked.label || 'Unavailable'}</strong></div><div className="stem-card-actions"><button className="danger" onClick={() => handleDeleteBlockedTime(blocked)} aria-label="Delete"><FaTrash /></button></div></article>)}
                </div>
            </section>

                {/* Plus options modal: Add Appointment / Block Time */}
                {showPlusOptionsModal && (
                    <div className="modal">
                        <div className="modal-content">
                            <h3>What would you like to do?</h3>
                            <button
                                onClick={() => {
                                    setShowPlusOptionsModal(false);
                                    setShowAppointmentModal(true);
                                    setEditingAppointment(null);
                                    setNewAppointment({
                                        title: '',
                                        client: '',
                                        date: selectedDate.toISOString().split('T')[0],
                                        time: '',
                                        endTime: '',
                                        description: '',
                                        price: '',
                                        notifyClient: false,
                                        recurrence: '',
                                        occurrences: 1,
                                        weekdays: [],
                                    });
                                }}
                            >
                                ➕ Add Appointment
                            </button>
                            <button
                                style={{ marginTop: '10px' }}
                                onClick={() => {
                                    setShowPlusOptionsModal(false);
                                    setShowBlockModal(true);
                                    setBlockWholeDay(false);
                                    setBlockDate(selectedKey);
                                    setBlockEndDate(selectedKey);
                                    setStatus({ type: '', message: '' });
                                }}
                            >
                                Block dates or times
                            </button>
                            <button
                                style={{ marginTop: '20px', color: 'gray' }}
                                onClick={() => setShowPlusOptionsModal(false)}
                            >
                                Cancel
                            </button>
                        </div>
                    </div>
                )}

                {showBlockModal && (
                    <div className="modal">
                        <div className="modal-content">
                            <h3>Block dates or times</h3>
                            <label>From date:</label>
                            <input type="date" value={blockDate} onChange={(e) => { setBlockDate(e.target.value); if (!blockEndDate || blockEndDate < e.target.value) setBlockEndDate(e.target.value); }} />
                            <label>Through date:</label>
                            <input type="date" min={blockDate} value={blockEndDate} onChange={(e) => setBlockEndDate(e.target.value)} />
                            <label className="block-all-day"><input type="checkbox" checked={blockWholeDay} onChange={(e) => setBlockWholeDay(e.target.checked)} /> All day</label>
                            {!blockWholeDay && <><label>Start time:</label>
                            <input type="time" value={blockStartTime} onChange={(e) => setBlockStartTime(e.target.value)} />
                            <label>End time:</label>
                            <input type="time" value={blockEndTime} onChange={(e) => setBlockEndTime(e.target.value)} /></>}
                            <label>Reason:</label>
                            <input type="text" value={blockLabel} onChange={(e) => setBlockLabel(e.target.value)} />
                            <p>New bookings will be unavailable on these dates. Existing appointments stay on the schedule.</p>
                            {status.type === 'error' && <p role="alert">{status.message}</p>}
                            <button onClick={handleBlockTime} disabled={savingBlock}>{savingBlock ? 'Saving…' : 'Block range'}</button>
                            <button onClick={() => setShowBlockModal(false)}>Cancel</button>
                        </div>
                    </div>
                )}

                {showAppointmentModal && (
                    <div className="modal">
                        <div className="modal-content">
                        {/* Appointment form */}
                        <h3>{editingAppointment ? 'Edit Appointment' : 'Add Appointment'}</h3>
                        <form onSubmit={handleAddOrUpdateAppointment}>
                            <label>
                            Title:
                            <select
                                value={newAppointment.title}
                                onChange={(e) => {
                                const selectedType = appointmentTypes.find((type) => type.title === e.target.value);
                                setNewAppointment({
                                    ...newAppointment,
                                    title: selectedType?.title || '',
                                    category: selectedType?.category || '',
                                });
                                }}
                                required
                            >
                                <option value="" disabled>Select an Appointment Type</option>
                                {appointmentTypes.map((type, index) => (
                                <option key={index} value={type.title}>
                                    {type.title}
                                </option>
                                ))}
                            </select>
                            </label>

                            <label>
                            Client:
                            <select
                                value={newAppointment.client}
                                onChange={(e) => setNewAppointment({ ...newAppointment, client: e.target.value })}
                                required
                            >
                                <option value="" disabled>Select a Client</option>
                                {clients.map((client) => (
                                <option key={client.id} value={client.id}>
                                    {client.full_name}
                                </option>
                                ))}
                            </select>
                            </label>

                            <label>
                            Date:
                            <input
                                type="date"
                                value={newAppointment.date || ''}
                                onChange={(e) => setNewAppointment({ ...newAppointment, date: e.target.value })}
                                required
                            />
                            </label>

                            <label>
                            Time:
                            <input
                                type="time"
                                value={newAppointment.time}
                                onChange={(e) => {
                                    const nextTime = e.target.value;
                                    const previousStart = clockMinutes(newAppointment.time);
                                    const previousEnd = clockMinutes(newAppointment.endTime);
                                    const duration = previousStart !== null && previousEnd !== null && previousEnd > previousStart
                                        ? previousEnd - previousStart
                                        : 60;
                                    const nextStart = clockMinutes(nextTime);
                                    const nextEnd = nextStart === null ? null : nextStart + duration;
                                    setNewAppointment({
                                        ...newAppointment,
                                        time: nextTime,
                                        endTime: nextEnd !== null && nextEnd < 24 * 60 ? clockTime(nextEnd) : '',
                                    });
                                }}
                                required
                            />
                            </label>

                            <label>
                            End Time:
                            <input
                                type="time"
                                value={newAppointment.endTime}
                                onChange={(e) => setNewAppointment({ ...newAppointment, endTime: e.target.value })}
                                required
                            />
                            </label>

                            <label>
                            Repeat:
                            <select
                                value={newAppointment.recurrence || ''}
                                onChange={(e) => setNewAppointment({ ...newAppointment, recurrence: e.target.value })}
                            >
                                <option value="">None</option>
                                <option value="weekly">Weekly</option>
                                <option value="biweekly">Biweekly</option>
                                <option value="monthly">Monthly</option>
                            </select>
                            </label>

                            {newAppointment.recurrence && (
                            <>
                                <label>
                                Occurrences:
                                <input
                                    type="number"
                                    min="1"
                                    value={newAppointment.occurrences || 1}
                                    onChange={(e) => setNewAppointment({ ...newAppointment, occurrences: parseInt(e.target.value) })}
                                />
                                </label>

                                {(newAppointment.recurrence === 'weekly' || newAppointment.recurrence === 'biweekly') && (
                                <div>
                                    <label>Select days:</label>
                                    <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                    {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day) => (
                                        <label key={day}>
                                        <input
                                            type="checkbox"
                                            checked={newAppointment.weekdays?.includes(day) || false}
                                            onChange={(e) => {
                                            const checked = e.target.checked;
                                            const updated = new Set(newAppointment.weekdays || []);
                                            checked ? updated.add(day) : updated.delete(day);
                                            setNewAppointment({ ...newAppointment, weekdays: Array.from(updated) });
                                            }}
                                        />
                                        {day.slice(0, 3)}
                                        </label>
                                    ))}
                                    </div>
                                </div>
                                )}
                            </>
                            )}

                            <label>
                            Description:
                            <textarea
                                value={newAppointment.description}
                                onChange={(e) => setNewAppointment({ ...newAppointment, description: e.target.value })}
                            />
                            </label>

                            <label>
                            Expected payout for this session ($):
                            <input
                                type="number"
                                min="0"
                                step="0.01"
                                value={newAppointment.price}
                                onChange={(e) => setNewAppointment({ ...newAppointment, price: e.target.value })}
                                placeholder="Use the listed appointment price"
                            />
                            </label>
                            <small>For third party sessions such as Step Up, enter what you expect to earn. This does not mark the client as paid.</small>
                            {editingAppointment && <div className="appointment-status-editor"><label>Status note (optional)<input value={statusNote} maxLength={1000} onChange={event => setStatusNote(event.target.value)} /></label><label>Cancellation notice received (optional; defaults to now)<input type="datetime-local" value={cancellationNoticeTime} onChange={event => setCancellationNoticeTime(event.target.value)} /></label><label>Appointment status<select value={editingAppointment.status || 'scheduled'} disabled={statusSaving} onChange={event => changeAppointmentStatus([editingAppointment.id], event.target.value)}>{statuses.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label><small>Status saves immediately. Late cancellations become No-show and use a session. To reschedule, change the date/time and save the appointment.</small></div>}

                            <label className="block-all-day">
                                <input
                                    type="checkbox"
                                    checked={Boolean(newAppointment.notifyClient)}
                                    onChange={(e) => setNewAppointment({ ...newAppointment, notifyClient: e.target.checked })}
                                />
                                Send email and calendar notification to client
                            </label>
                            <small>Leave this unchecked for internal corrections or updates that do not require a client notification.</small>

                            <button type="submit">{editingAppointment ? 'Update Appointment' : 'Add Appointment'}</button>
                            <button
                            type="button"
                            onClick={() => setShowAppointmentModal(false)}
                            style={{ marginLeft: '10px' }}
                            >
                            Cancel
                            </button>
                        </form>
                        </div>
                    </div>
                    )}

        </div>
    );
};

export default SchedulingPage;
