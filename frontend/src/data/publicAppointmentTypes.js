import appointmentTypes from "./appointmentTypes.json";

export default appointmentTypes.filter((type) => !type.adminOnly);
