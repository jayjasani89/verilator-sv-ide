class my_item extends uvm_sequence_item;
  `uvm_object_utils(my_item)
  rand bit [7:0] data;
  rand bit       last;
  constraint c_data { data < 8'd200; }

  function new(string name = "my_item");
    super.new(name);
  endfunction

  function string convert2string();
    return $sformatf("data=%0h last=%0b", data, last);
  endfunction
endclass
