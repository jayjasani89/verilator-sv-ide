// Error-injecting driver, used through a factory override in my_test.
class my_err_driver extends my_driver;
  `uvm_component_utils(my_err_driver)

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  virtual protected task drive_item(my_item item);
    item.data = ~item.data;
    super.drive_item(item);
  endtask
endclass
