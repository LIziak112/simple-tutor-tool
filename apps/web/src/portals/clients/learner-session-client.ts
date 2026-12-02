import { z } from 'zod';
import {
  studentAssignmentListDataSchema, studentCourseDetailDataSchema, studentCourseListDataSchema,
  studentLectureDetailSchema, studentLectureListDataSchema, studentMeDataSchema, type StudentLoginRequest,
} from '@tutor/contract';
import type { HttpRuntime } from './http-runtime';
import type { ClientServices } from './service-types';

export function createLearnerSessionClient(http: HttpRuntime, _deps: () => ClientServices) {
  const { api } = http;
  return {
    loginStudentApi: (request: StudentLoginRequest) => api.request(studentMeDataSchema, '/api/public/student/login', { method: 'POST', json: request }),
    fetchStudentMe: () => api.request(studentMeDataSchema, '/api/student/me'),
    logoutStudentApi: () => api.request(z.null(), '/api/student/logout', { method: 'POST', json: {} }),
    fetchStudentAssignmentsApi: () => api.request(studentAssignmentListDataSchema, '/api/student/assignments'),
    fetchStudentLecturesApi: () => api.request(studentLectureListDataSchema, '/api/student/lectures'),
    fetchStudentCoursesApi: () => api.request(studentCourseListDataSchema, '/api/student/courses'),
    fetchStudentCourseApi: (id: string) => api.request(studentCourseDetailDataSchema, `/api/student/courses/${encodeURIComponent(id)}`),
    fetchStudentLectureApi: (id: string, courseId?: string) => api.request(studentLectureDetailSchema, `/api/student/lectures/${encodeURIComponent(id)}`, { query: { courseId } }),
  };
}
