-- Additive only: existing specialties and schedules remain unchanged.
-- Admin must review and explicitly assign subjects before creating/rescheduling classes.
CREATE TABLE "employee_class_qualifications" (
 "employee_id" UUID NOT NULL,
 "class_id" UUID NOT NULL,
 CONSTRAINT "employee_class_qualifications_pkey" PRIMARY KEY ("employee_id", "class_id"),
 CONSTRAINT "employee_class_qualifications_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employee_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 CONSTRAINT "employee_class_qualifications_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "employee_class_qualifications_class_id_idx" ON "employee_class_qualifications"("class_id");
