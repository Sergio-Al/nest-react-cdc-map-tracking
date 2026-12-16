import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";

/** Shown when a signed-in user opens a page their role may not see. */
const AccessDenied = () => {
  const { t } = useTranslation("common");

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted">
      <div className="text-center">
        <h1 className="mb-4 text-4xl font-bold">403</h1>
        <p className="mb-4 text-xl text-muted-foreground">{t("accessDenied.title")}</p>
        <Link to="/" className="text-primary underline hover:text-primary/90">
          {t("accessDenied.back")}
        </Link>
      </div>
    </div>
  );
};

export default AccessDenied;
