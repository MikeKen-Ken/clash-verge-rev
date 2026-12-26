import { Typography } from "@mui/material";

import appLogo from "@/assets/image/logo.png";

export const SidebarBrand = () => (
  <div className="sidebar-brand" aria-hidden="true">
    <img src={appLogo} alt="" />
    <Typography
      className="sidebar-brand__title"
      variant="subtitle1"
      fontWeight={700}
      noWrap
    >
      RocketX
    </Typography>
  </div>
);
