import { useI18n } from "../i18n";
import { pickFiles, type PickedFile } from "../lib/uploads";
import { withPicker } from "../model/lock";
import { notify } from "../model/undo";
import { Icons } from "./icons";
import { MenuButton } from "./ui";

type Source = "files" | "photos" | "camera" | "paste";

export function AttachmentMenu({ add, onEdit, onDone }: {
  add(picker: () => Promise<PickedFile[]>): Promise<void>; onEdit(): void; onDone?(): void;
}) {
  const { t } = useI18n();
  const select = async (source: Source): Promise<PickedFile[]> => {
    if (source === "files") return pickFiles();
    if (source === "paste") {
      const clipboard = await import("expo-clipboard");
      const image = await clipboard.getImageAsync({format:"png"});
      if (!image) { notify(t("attach.empty")); return []; }
      const size = Math.floor((image.data.length - image.data.indexOf(",") - 1) * 3 / 4);
      return [{uri:image.data, name:"image.png", mimeType:"image/png", size}];
    }
    const picker = await import("expo-image-picker");
    if (source === "camera" && !(await picker.requestCameraPermissionsAsync()).granted) {
      notify(t("attach.permission"));
      return [];
    }
    const result = source === "camera"
      ? await picker.launchCameraAsync({mediaTypes:["images"], quality:1})
      : await picker.launchImageLibraryAsync({mediaTypes:["images"], allowsMultipleSelection:true, quality:1});
    if (result.canceled) return [];
    return result.assets.map((a,i) => ({
      uri:a.uri, name:a.fileName ?? a.uri.split("/").pop() ?? `photo-${i+1}.jpg`, size:a.fileSize, mimeType:a.mimeType,
    }));
  };
  const choose = (source: Source) => {
    void add(async () => {
      const files = await withPicker(() => select(source));
      if (files.length) onEdit();
      return files;
    }).catch(() => notify(t("common.error"))).finally(onDone);
  };
  return <MenuButton variant="icon" icon={Icons.attach} label={t("attach.add")} items={[
    { key:"files", label:t("attach.add"), icon:Icons.file, onPress:()=>choose("files") },
    { key:"photos", label:t("attach.photos"), icon:Icons.image, onPress:()=>choose("photos") },
    { key:"camera", label:t("attach.camera"), icon:Icons.camera, onPress:()=>choose("camera") },
    { key:"paste", label:t("attach.paste"), icon:Icons.copy, onPress:()=>choose("paste") },
  ]} />;
}
