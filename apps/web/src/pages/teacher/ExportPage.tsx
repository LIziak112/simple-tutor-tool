import { useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { ExportWizard } from "@/features/export/ExportWizard";

export function ExportPage() {
  const [searchParams] = useSearchParams();
  const initialStudentId = searchParams.get("studentId");
  return (
    <PageShellContainer width="standard">
      <ExportWizard initialStudentId={initialStudentId} />
    </PageShellContainer>
  );
}

export default ExportPage;
