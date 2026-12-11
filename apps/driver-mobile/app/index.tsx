import { useAuth } from "@clerk/clerk-expo";
import { Redirect } from "expo-router";

const Page = () => {
  const { isSignedIn } = useAuth();
  return <Redirect href={isSignedIn ? "/(driver)/drive" : "/(auth)/sign-in"} />;
};

export default Page;
