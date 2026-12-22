// Tiny shared client-side state for the admin portal (session info + caches).
// NOTE: this is UI state only — all application data lives in Supabase.
export const state = {
  admin: null,
  courses: [],
  students: [],
  currentView: 'dashboard',
  currentCourseId: null
};

export const NAV_LABELS = {
  dashboard: 'Dashboard',
  courses: 'Manage Courses',
  pdfs: 'Manage PDFs',
  ai: 'AI PDF Processing',
  students: 'Manage Students',
  requests: 'Registration Requests',
  assignments: 'Assign Courses',
  tests: 'Test Management',
  results: 'Student Results',
  analytics: 'Performance Analytics',
  downloads: 'Download Centre',
  settings: 'Settings',
  logout: 'Logout'
};
export const NAV_ICONS = {
  dashboard: 'dashboard', courses: 'book', pdfs: 'file', ai: 'spark',
  students: 'users', requests: 'inbox', assignments: 'link',
  tests: 'clipboard', results: 'trophy', analytics: 'chart',
  downloads: 'download', settings: 'settings', logout: 'logout'
};
